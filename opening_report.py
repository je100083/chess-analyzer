"""開局弱點：哪些開局不擅長、哪些開局失誤常犯。

輸入是 report.game_stats() 整理好的每盤資料，只看前 OPENING_PLIES 個半步。
"""
from collections import Counter, defaultdict

import chess

OPENING_PLIES = 24   # 前 12 回合
MISTAKE_LOSS = 5     # 勝率損失達 5% 就算開局失誤（不精確以上）
MIN_GAMES = 3        # 少於這個盤數不下結論
# 開局後的勝率要和「正常水準」比：執白本來就略好、執黑略差
PAR = {"white": 52, "black": 48}

MOTIFS = {
    "tactic": ("漏看對方的吃子或戰術",
               "開局裡最傷的一種。每次走子前先看對方所有的將軍和吃子，尤其是 f2／f7、沒保護的輕子和兵。"),
    "missed": ("沒抓到得子的機會",
               "對方在開局走錯時先別急著照計畫出子，停下來看有沒有能直接吃子或雙重攻擊的著法。"),
    "king": ("動王，失去入堡權利", "除非被迫，開局不要動王；儘早完成入堡。"),
    "queen": ("后太早出動", "后太早出來容易被對方邊出子邊追打。先出馬和象、入堡，再決定后的位置。"),
    "repeat": ("同一個子重複走，出子落後", "輕子還沒出完之前，盡量每步動一個新的子。"),
    "flank": ("走側翼兵，耽誤出子", "a、b、g、h 兵的推進先問有沒有具體目的；沒有的話，出子和入堡優先。"),
    "capture": ("不該吃或換的時機", "吃子前先想對方吃回後誰的子力更活躍；不要幫對方出子或打開對方想要的線。"),
    "pawn": ("中心兵的推進或選擇不對", "這類錯誤和該開局的兵型有關，建議針對常下的開局弄懂中心該推、該換還是該維持。"),
    "develop": ("其他：出子位置或時機不對", "查一下這個開局裡馬和象通常放在哪一格，以及原因。"),
}
IGNORED = ("best", "brilliant", "great", "forced")


class MoveHabits:
    """沿著對局追蹤某一方動過哪些子，用來判斷是否重複走同一個子。"""

    def __init__(self, color):
        self.color = color
        self.moved = set()

    def motif(self, before, move, etype):
        piece = before.piece_at(move.from_square)
        if etype in ("hung_piece", "allowed_tactic", "allowed_mate"):
            return "tactic"
        if etype in ("missed_tactic", "missed_mate"):
            return "missed"
        if piece.piece_type == chess.KING:
            return "king" if before.has_castling_rights(self.color) and not before.is_castling(move) else "develop"
        if piece.piece_type == chess.QUEEN and before.fullmove_number <= 8:
            return "queen"
        if piece.piece_type != chess.PAWN and move.from_square in self.moved and self._undeveloped(before) >= 2:
            return "repeat"
        if before.is_capture(move):
            return "capture"
        if piece.piece_type == chess.PAWN:
            return "flank" if chess.square_file(move.from_square) in (0, 1, 6, 7) else "pawn"
        return "develop"

    def _undeveloped(self, board):
        rank = chess.BB_RANK_1 if self.color == chess.WHITE else chess.BB_RANK_8
        minors = board.pieces(chess.KNIGHT, self.color) | board.pieces(chess.BISHOP, self.color)
        return len(minors & chess.SquareSet(rank))

    def update(self, board_before, move):
        if board_before.turn == self.color:
            self.moved.discard(move.from_square)
            self.moved.add(move.to_square)
        else:
            self.moved.discard(move.to_square)  # 被吃掉了


def split_opening(name):
    """'C41 Philidor Defense: Hanham Variation' → ('Philidor Defense', 'Hanham Variation')"""
    if not name:
        return "未知開局", ""
    head, _, rest = name.partition(" ")
    if len(head) == 3 and head[0].isalpha() and head[1:].isdigit():
        name = rest
    family, _, variation = name.partition(":")
    return family.strip(), variation.strip()


def _avg(values):
    values = [v for v in values if v is not None]
    return round(sum(values) / len(values), 1) if values else None


def _errors(game):
    return [m for m in game["openingMoves"] if m["loss"] >= MISTAKE_LOSS and m["cls"] not in IGNORED]


def _summary(games):
    moves = [m for g in games for m in g["openingMoves"]]
    decided = [g for g in games if g["result"] != "unknown"]
    points = sum({"win": 1, "draw": 0.5}.get(g["result"], 0) for g in decided)
    return {
        "games": len(games),
        "wins": sum(g["result"] == "win" for g in games),
        "draws": sum(g["result"] == "draw" for g in games),
        "losses": sum(g["result"] == "loss" for g in games),
        "score": round(100 * points / len(decided), 1) if decided else None,
        "acc": _avg([m["acc"] for m in moves]),
        "exitWp": _avg([g["exitWp"] for g in games]),
        "errorsPerGame": round(sum(len(_errors(g)) for g in games) / len(games), 2) if games else None,
    }


def _verdict(row, color, games):
    """weak = 開局就落後；later = 開局沒問題但輸在後面；good；ok；few = 盤數太少。
    盤數少時把差距打折，避免一兩盤就下結論。"""
    n = row["games"]
    if n < MIN_GAMES or row["exitWp"] is None:
        return "few"
    shrink = n / (n + 2)
    edge = (row["exitWp"] - PAR[color]) * shrink
    exits = sorted(g["exitWp"] for g in games if g["exitWp"] is not None)
    # 去掉最差的一盤仍然落後才算，避免被單一盤拉低
    if edge <= -3 and len(exits) >= MIN_GAMES and _avg(exits[1:]) <= PAR[color] - 3:
        return "weak"
    behind = sum(w < PAR[color] - 2 for w in exits)
    if row["score"] is not None and (row["score"] - 50) * shrink <= -10 and edge > -3 and behind * 2 < len(exits):
        return "later"
    # 同樣地，去掉最好的一盤仍然占優才算擅長
    return "good" if edge >= 3 and len(exits) >= MIN_GAMES and _avg(exits[:-1]) >= PAR[color] + 3 else "ok"


def _game_ref(g):
    errs = _errors(g)
    return {"key": g["key"], "opponent": g["opponent"], "date": g["date"], "result": g["result"],
            "exitWp": g["exitWp"], "errors": len(errs),
            "ply": errs[0]["ply"] if errs else min(OPENING_PLIES, g["plies"]),
            "san": errs[0]["san"] if errs else None}


def _openings(games):
    groups = defaultdict(list)
    for g in games:
        groups[(g["color"], split_opening(g["opening"])[0])].append(g)
    rows = []
    for (color, name), gs in groups.items():
        row = _summary(gs)
        row.update({"color": color, "name": name, "verdict": _verdict(row, color, gs)})
        variations = defaultdict(list)
        for g in gs:
            variations[split_opening(g["opening"])[1] or "（主線／未細分）"].append(g)
        row["variations"] = sorted(({"name": v, **_summary(vs)} for v, vs in variations.items()),
                                   key=lambda v: -v["games"])
        row["gameList"] = [_game_ref(g) for g in gs[:30]]
        rows.append(row)
    order = {"weak": 0, "later": 1, "ok": 2, "good": 3, "few": 4}
    rows.sort(key=lambda r: (order[r["verdict"]], -r["games"],
                             r["exitWp"] if r["exitWp"] is not None else 50))
    return rows


def _recurring(games):
    """同一個局面走錯兩次以上。以局面（不是著法順序）比對，所以轉移順序也算同一個。"""
    spots = defaultdict(list)
    for g in games:
        for m in g["openingMoves"]:
            spots[(m["epd"], g["color"])].append((g, m))
    out = []
    for (epd, color), hits in spots.items():
        by_move = defaultdict(list)
        for g, m in hits:
            by_move[m["uci"]].append((g, m))
        bad = []
        for uci, items in by_move.items():
            loss = sum(m["loss"] for _, m in items) / len(items)
            ignored = sum(m["cls"] in IGNORED for _, m in items)
            if loss >= MISTAKE_LOSS and ignored * 2 < len(items):
                bad.append({"uci": uci, "san": items[0][1]["san"], "count": len(items), "loss": round(loss, 1)})
        count = sum(b["count"] for b in bad)
        if count < 2:
            continue
        bad.sort(key=lambda b: -b["count"] * b["loss"])
        bad_ucis = {b["uci"] for b in bad}
        wrong = [(g, m) for g, m in hits if m["uci"] in bad_ucis]
        deepest = max((m for _, m in hits), key=lambda m: m["depth"] or 0)
        out.append({
            "fen": wrong[0][1]["fen"], "color": color,
            "moveNo": wrong[0][1]["moveNo"],
            "opening": Counter(g["opening"] for g, _ in wrong).most_common(1)[0][0],
            "reached": len(hits), "wrong": count, "bad": bad[:5],
            "best": deepest["best"], "bestUci": deepest["bestUci"], "depth": deepest["depth"],
            "cost": round(sum(b["count"] * b["loss"] for b in bad), 1),
            "lastDate": wrong[0][0]["date"],
            "lastWasRight": hits[0][1]["uci"] not in bad_ucis,
            "games": [{"key": g["key"], "ply": m["ply"], "san": m["san"], "opponent": g["opponent"],
                       "date": g["date"], "result": g["result"]} for g, m in wrong[:8]],
        })
    out.sort(key=lambda r: -r["cost"])
    return out[:10]


def _habits(games):
    """同一個開局裡，同一步棋在不同盤、不同局面都出錯（不分局面，所以比 _recurring 寬鬆）。"""
    groups = defaultdict(list)
    for g in games:
        for m in _errors(g):
            groups[(g["color"], split_opening(g["opening"])[0], m["san"])].append((g, m))
    rows = []
    for (color, family, san), items in groups.items():
        n = len({g["key"] for g, _ in items})
        if n < 2 or len({m["epd"] for _, m in items}) < 2:  # 局面都一樣的已經在 _recurring
            continue
        rows.append({
            "color": color, "opening": family, "san": san, "games": n,
            "played": sum(any(m["san"] == san for m in g["openingMoves"]) for g in games
                          if g["color"] == color and split_opening(g["opening"])[0] == family),
            "loss": _avg([m["loss"] for _, m in items]),
            "cost": sum(m["loss"] for _, m in items),
            "examples": [{"key": g["key"], "ply": m["ply"], "san": m["san"], "best": m["best"], "moveNo": m["moveNo"],
                          "color": color, "loss": m["loss"], "opponent": g["opponent"]} for g, m in items[:6]],
        })
    rows.sort(key=lambda r: (-r["games"], -r["cost"]))
    return rows[:8]


def _motifs(games):
    groups = defaultdict(list)
    for g in games:
        for m in _errors(g):
            groups[m["motif"]].append((g, m))
    total = sum(len(v) for v in groups.values())
    rows = []
    for key, items in groups.items():
        items.sort(key=lambda x: -x[1]["loss"])
        rows.append({
            "key": key, "name": MOTIFS[key][0], "advice": MOTIFS[key][1], "count": len(items),
            "share": round(100 * len(items) / total, 1),
            "games": len({g["key"] for g, _ in items}),
            "loss": _avg([m["loss"] for _, m in items]),
            "examples": [{"key": g["key"], "ply": m["ply"], "san": m["san"], "best": m["best"], "moveNo": m["moveNo"],
                          "color": g["color"], "loss": m["loss"], "opponent": g["opponent"]} for g, m in items[:3]],
        })
    rows.sort(key=lambda r: -r["count"])
    return rows


def build_opening_report(games):
    """games 由新到舊排序。"""
    games = [g for g in games if g["openingMoves"]]
    if not games:
        return {"games": 0}
    openings = _openings(games)
    recurring = _recurring(games)
    motifs = _motifs(games)
    by_color = {c: _summary([g for g in games if g["color"] == c]) for c in ("white", "black")}
    return {
        "games": len(games),
        "moves": OPENING_PLIES // 2,
        "overall": _summary(games),
        "byColor": by_color,
        "par": PAR,
        "openings": openings,
        "recurring": recurring,
        "habits": _habits(games),
        "motifs": motifs,
        "insights": _insights(games, openings, motifs),
    }


def _few(row):
    return "盤數還少，先當參考。" if row["games"] < 6 else ""


def _insights(games, openings, motifs):
    """重複走錯的局面另外列（要先經過深度複查），這裡只放開局與失誤型態的結論。"""
    out = []
    side = {"white": "執白", "black": "執黑"}
    weak = [o for o in openings if o["verdict"] == "weak"]
    weak.sort(key=lambda o: (o["exitWp"] - PAR[o["color"]]) * o["games"])
    for o in weak[:2]:
        out.append({
            "title": f"不擅長：{side[o['color']]}下 {o['name']}",
            "detail": f"下了 {o['games']} 盤，走完開局時平均勝率只剩 {o['exitWp']}%"
                      f"（{side[o['color']]}正常約 {PAR[o['color']]}%），平均每盤 {o['errorsPerGame']} 次開局失誤，"
                      f"得分率 {o['score']}%。{_few(o)}",
            "advice": "在下方表格點開這個開局，看是哪個變化、從哪一步開始落後，先把那幾步弄懂。"})
    later = [o for o in openings if o["verdict"] == "later"]
    if later:
        o = min(later, key=lambda o: (o["score"] - 50) * o["games"])
        out.append({
            "title": f"{side[o['color']]}下 {o['name']}：開局沒問題，輸在後面",
            "detail": f"{o['games']} 盤得分率只有 {o['score']}%，但走完開局時平均勝率有 {o['exitWp']}%。{_few(o)}",
            "advice": "不必急著換開局。要補的是這個開局走完之後的中局計畫。"})
    average = _summary(games)["errorsPerGame"]
    sloppy = [o for o in openings if o["games"] >= 5 and o not in weak[:2]
              and o["errorsPerGame"] >= max(1, average * 1.3)]
    if sloppy:
        o = max(sloppy, key=lambda o: o["errorsPerGame"])
        out.append({
            "title": f"失誤最多的開局：{side[o['color']]}下 {o['name']}",
            "detail": f"{o['games']} 盤平均每盤 {o['errorsPerGame']} 次開局失誤（你的整體平均是 {average} 次），"
                      f"走完開局時平均勝率 {o['exitWp']}%，得分率 {o['score']}%。",
            "advice": "在下方表格點開這個開局，逐盤看第一個失誤出現在哪一步，從最常遇到的變化開始補。"})
    total = sum(m["count"] for m in motifs)
    # 「其他」沒有具體練法，不當成重點；其餘依總損失挑最值得先改的
    named = [m for m in motifs if m["key"] != "develop" and m["count"] >= 3]
    if total >= 5 and named:
        m = max(named, key=lambda m: m["count"] * m["loss"])
        out.append({
            "title": f"最值得先改的失誤型態：{m['name']}",
            "detail": f"{total} 次開局失誤中有 {m['count']} 次（{m['share']}%），出現在 {m['games']} 盤棋裡，"
                      f"平均每次損失 {m['loss']}% 勝率。",
            "advice": m["advice"]})
    return out
