"""從多盤已分析的對局，統計某位玩家的弱點。

輸入是 server.py 存下的分析紀錄（每盤棋一份，含 PGN 與每個局面的評估/判定），
只看該玩家自己走的著法。
"""
import io
from collections import defaultdict

import chess
import chess.pgn

from opening_report import OPENING_PLIES, MoveHabits, build_opening_report

BAD = ("mistake", "blunder", "miss")
PHASE_NAMES = {"opening": "開局", "middlegame": "中局", "endgame": "殘局"}
TC_NAMES = {"bullet": "子彈棋", "blitz": "閃電棋", "rapid": "快棋", "daily": "每日棋", "unknown": "其他"}
TYPE_NAMES = {
    "hung_piece": "送子／漏看對方吃子",
    "allowed_tactic": "被對方戰術得子（雙抓、牽制、抽將…）",
    "allowed_mate": "沒注意到對方的殺棋",
    "missed_mate": "錯過自己的殺棋",
    "missed_tactic": "錯過戰術機會",
    "positional": "局面判斷失誤",
}
TYPE_ADVICE = {
    "hung_piece": "每走一步前做「安全檢查」：對方下一步能吃我什麼？我剛動的子、和它原本保護的子，還有沒有保護？",
    "allowed_tactic": "走之前想一下對方的強制著法：有沒有一步能同時攻擊兩個子、或將軍順便吃子？注意同一條線上的王、后、車（牽制與串打）。",
    "allowed_mate": "多注意王的安全：底線有沒有退路、王前的兵有沒有亂動；對方的將軍與威脅要先看。",
    "missed_mate": "練習殺法題（兩步殺、三步殺）。對方的王一暴露，就先把所有將軍的走法想一遍。",
    "missed_tactic": "多做戰術題。每步先找「將軍、吃子、威脅」三種強制著法，特別是在對手剛走錯之後。",
    "positional": "這類失誤不是看漏，而是計畫或判斷錯誤；可以多看有講解的大師對局，學習兵型與子力配置。",
}


def time_class_of(tc):
    if not tc or tc == "-":
        return "unknown"
    if "/" in tc:
        return "daily"
    base, _, inc = tc.partition("+")
    try:
        est = int(base) + 40 * int(inc or 0)
    except ValueError:
        return "unknown"
    if est < 180:
        return "bullet"
    if est < 600:
        return "blitz"
    return "rapid"


def phase_of(board, ply):
    pieces = sum(len(board.pieces(pt, c)) for pt in (chess.KNIGHT, chess.BISHOP, chess.ROOK, chess.QUEEN)
                 for c in (chess.WHITE, chess.BLACK))
    if pieces <= 6:
        return "endgame"
    if ply < OPENING_PLIES:
        return "opening"
    return "middlegame"


def user_mate(score, color):
    """分數中的殺棋步數，換成該玩家視角（正 = 他能殺對方）；沒有殺棋回傳 None。"""
    m = score.get("mate")
    if m is None or m == 0:
        return None
    return m if color == chess.WHITE else -m


VALUE = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 0}


def material(board, color):
    """color 方的子力減去對方的子力。"""
    return sum(VALUE[p.piece_type] * (1 if p.color == color else -1) for p in board.piece_map().values())


def pv_swing(board, sans, color, plies=4):
    """照引擎的最佳變化走幾步後，color 方子力的增減。"""
    b = board.copy(stack=False)
    start = material(b, color)
    for san in (sans or [])[:plies]:
        try:
            b.push_san(san)
        except ValueError:
            break
    return material(b, color) - start


def error_type(cls, before, after, pos_before, pos_after, color):
    bm = user_mate(pos_before["score"], color)
    am = user_mate(pos_after["score"], color)
    if am is not None and am < 0 and not (bm is not None and bm < 0):
        return "allowed_mate"
    if bm is not None and bm > 0 and not (am is not None and am > 0):
        return "missed_mate"
    # 對方的最佳回應能讓你丟子 → 送子 / 被戰術得子
    if pv_swing(after, pos_after.get("pv"), color) <= -2:
        reply = pos_after.get("bestUci")
        mv = chess.Move.from_uci(reply) if reply else None
        if mv and mv in after.legal_moves and after.is_capture(mv) and not after.is_en_passant(mv):
            victim = after.piece_at(mv.to_square)
            if victim and victim.piece_type != chess.PAWN:
                return "hung_piece"
        return "allowed_tactic"
    # 你原本的最佳著法能得子 → 錯過戰術
    if cls == "miss" or pv_swing(before, pos_before.get("pv"), color) >= 2:
        return "missed_tactic"
    return "positional"


def sustained(values, test):
    """連續兩個局面都符合條件（避免引擎評估一時跳動）。"""
    return any(test(a) and test(b) for a, b in zip(values, values[1:]))


def game_stats(rec, user):
    game = chess.pgn.read_game(io.StringIO(rec["pgn"]))
    if game is None:
        return None
    h = game.headers
    u = user.lower()
    if h.get("White", "").lower() == u:
        color = chess.WHITE
    elif h.get("Black", "").lower() == u:
        color = chess.BLACK
    else:
        return None
    positions = rec["positions"]
    tc = h.get("TimeControl", "")
    tclass = time_class_of(tc)
    try:
        base = int(tc.split("+")[0]) if tclass not in ("daily", "unknown") else None
    except ValueError:
        base = None

    res = h.get("Result", "*")
    if res == "1/2-1/2":
        result = "draw"
    elif res in ("1-0", "0-1"):
        result = "win" if (res == "1-0") == (color == chess.WHITE) else "loss"
    else:
        result = "unknown"

    pov = (lambda w: w) if color == chess.WHITE else (lambda w: 100 - w)
    board = game.board()
    moves = []
    opening_moves = []
    habits = MoveHabits(color)
    for j, node in enumerate(game.mainline(), start=1):
        if j >= len(positions):
            break
        before = board.copy(stack=False)
        mover = board.turn
        board.push(node.move)
        judge = positions[j].get("judge")
        if mover != color or not judge:
            habits.update(before, node.move)
            continue
        clock = node.clock() if base else None
        low_time = clock is not None and (clock < 30 or clock < base * 0.1)
        m = {
            "ply": j,
            "san": before.san(node.move),
            "cls": judge["cls"],
            "acc": judge["acc"],
            "loss": judge["loss"],
            "better": judge.get("betterSan"),
            "phase": phase_of(before, j - 1),
            "lowTime": low_time,
            "hasClock": clock is not None,
        }
        if m["cls"] in BAD:
            m["type"] = error_type(m["cls"], before, board, positions[j - 1], positions[j], color)
        moves.append(m)
        if j <= OPENING_PLIES:
            etype = m.get("type") or error_type(m["cls"], before, board, positions[j - 1], positions[j], color)
            opening_moves.append({
                "ply": j, "moveNo": before.fullmove_number, "fen": before.fen(), "epd": before.epd(),
                "uci": node.move.uci(), "san": m["san"], "cls": m["cls"], "acc": m["acc"], "loss": m["loss"],
                "best": positions[j - 1].get("best"), "bestUci": positions[j - 1].get("bestUci"),
                "depth": positions[j - 1].get("depth"), "motif": habits.motif(before, node.move, etype),
            })
        habits.update(before, node.move)

    user_wps = [pov(p["wp"]) for p in positions]
    # 走完開局時的勝率；提早結束的棋取最後一個局面（常常就是開局崩掉），不到 5 回合的不算
    exit_i = min(OPENING_PLIES, len(user_wps) - 1)
    exit_wp = round(user_wps[exit_i], 1) if exit_i >= 10 else None
    return {
        "key": rec["key"],
        "color": "white" if color == chess.WHITE else "black",
        "opponent": h.get("Black" if color == chess.WHITE else "White", "?"),
        "date": h.get("UTCDate") or h.get("Date", ""),
        "time": h.get("UTCTime", ""),
        "timeClass": tclass,
        "result": result,
        "opening": positions[min(OPENING_PLIES, len(positions) - 1)].get("opening") or "",
        "plies": len(positions) - 1,
        "openingMoves": opening_moves,
        "moves": moves,
        "acc": sum(m["acc"] for m in moves) / len(moves) if moves else None,
        "exitWp": exit_wp,
        "wasWinning": sustained(user_wps, lambda w: w >= 80),
        "wasLosing": sustained(user_wps, lambda w: w <= 20),
    }


def _pct(a, b):
    return round(100 * a / b, 1) if b else None


def _move_group(moves):
    n = len(moves)
    bad = sum(1 for m in moves if m["cls"] in BAD)
    return {
        "moves": n,
        "acc": round(sum(m["acc"] for m in moves) / n, 1) if n else None,
        "errorRate": _pct(bad, n),
        "blunders": sum(1 for m in moves if m["cls"] == "blunder"),
    }


def _game_group(games):
    n = len(games)
    score = sum(1 if g["result"] == "win" else 0.5 if g["result"] == "draw" else 0 for g in games)
    accs = [g["acc"] for g in games if g["acc"] is not None]
    return {
        "games": n,
        "wins": sum(1 for g in games if g["result"] == "win"),
        "draws": sum(1 for g in games if g["result"] == "draw"),
        "losses": sum(1 for g in games if g["result"] == "loss"),
        "score": _pct(score, n),
        "acc": round(sum(accs) / len(accs), 1) if accs else None,
    }


_stats_cache = {}  # 同一份紀錄不必每次重算（報告在批次分析時會一直更新）


def cached_stats(rec, user):
    k = (rec["key"], rec["saved"], rec["depth"], len(rec["positions"]), user.lower())
    if k not in _stats_cache:
        if len(_stats_cache) > 2000:
            _stats_cache.clear()
        _stats_cache[k] = game_stats(rec, user)
    return _stats_cache[k]


def build_report(full_records, opening_records, user, tc="all", limit=None):
    """full_records 是整盤分析，opening_records 只分析了開局。
    開局報告兩種都用（同一盤取較深的）；其他統計只用整盤分析。"""
    full = {r["key"]: r for r in full_records}
    deepest = {r["key"]: r for r in opening_records}
    for key, r in full.items():
        if key not in deepest or r["depth"] >= deepest[key]["depth"]:
            deepest[key] = r
    picked = []
    for key, r in deepest.items():
        g = cached_stats(r, user)
        if g and g["moves"] and (tc == "all" or g["timeClass"] == tc):
            picked.append(g)
    picked.sort(key=lambda g: (g["date"], g["time"]), reverse=True)
    if limit:
        picked = picked[:limit]
    opening = build_opening_report(picked)
    games = [cached_stats(full[g["key"]], user) for g in picked if g["key"] in full]
    if not games:
        return {"user": user, "games": 0, "opening": opening}

    all_moves = [m for g in games for m in g["moves"]]
    n = len(games)
    overall = _game_group(games)
    overall.update(_move_group(all_moves))
    for cls in ("blunder", "mistake", "miss", "inaccuracy"):
        overall[cls + "PerGame"] = round(sum(1 for m in all_moves if m["cls"] == cls) / n, 2)

    by_phase = {p: _move_group([m for m in all_moves if m["phase"] == p]) for p in PHASE_NAMES}
    by_color = {c: _game_group([g for g in games if g["color"] == c]) for c in ("white", "black")}
    for c in by_color:
        by_color[c].update({k: v for k, v in _move_group(
            [m for g in games if g["color"] == c for m in g["moves"]]).items() if k == "errorRate"})
    tcs = sorted({g["timeClass"] for g in games})
    by_tc = {t: _game_group([g for g in games if g["timeClass"] == t]) for t in tcs}

    clocked = [m for m in all_moves if m["hasClock"]]
    time_pressure = {
        "normal": _move_group([m for m in clocked if not m["lowTime"]]),
        "low": _move_group([m for m in clocked if m["lowTime"]]),
    }

    bad_moves = [m for m in all_moves if m["cls"] in BAD]
    types = defaultdict(int)
    for m in bad_moves:
        types[m["type"]] += 1
    error_types = sorted(({"type": t, "name": TYPE_NAMES[t], "count": c, "share": _pct(c, len(bad_moves))}
                          for t, c in types.items()), key=lambda x: -x["count"])

    winning = [g for g in games if g["wasWinning"]]
    losing = [g for g in games if g["wasLosing"]]
    conversion = {
        "winningGames": len(winning),
        "converted": sum(1 for g in winning if g["result"] == "win"),
        "thrown": sum(1 for g in winning if g["result"] in ("loss", "draw")),
        "losingGames": len(losing),
        "saved": sum(1 for g in losing if g["result"] in ("win", "draw")),
    }

    worst = []
    for g in games:
        for m in g["moves"]:
            if m["cls"] in BAD:
                worst.append({"key": g["key"], "ply": m["ply"], "san": m["san"], "better": m["better"],
                              "loss": m["loss"], "cls": m["cls"], "type": TYPE_NAMES[m["type"]],
                              "opponent": g["opponent"], "date": g["date"], "color": g["color"],
                              "phase": PHASE_NAMES[m["phase"]]})
    worst.sort(key=lambda w: -w["loss"])

    return {
        "user": user,
        "games": n,
        "overall": overall,
        "byPhase": by_phase,
        "byColor": by_color,
        "byTimeClass": by_tc,
        "timePressure": time_pressure,
        "errorTypes": error_types,
        "opening": opening,
        "conversion": conversion,
        "worst": worst[:12],
        "insights": insights(overall, by_phase, by_color, time_pressure, error_types, conversion, n),
        "recentGames": [{k: g[k] for k in ("key", "color", "opponent", "date", "timeClass", "result", "opening")}
                        | {"acc": round(g["acc"], 1) if g["acc"] is not None else None} for g in games[:50]],
    }


def insights(overall, by_phase, by_color, tp, error_types, conv, n):
    """依統計結果挑出最需要改進的地方（規則式），依嚴重程度排序。"""
    out = []

    def add(weight, title, detail, advice):
        out.append({"weight": weight, "title": title, "detail": detail, "advice": advice})

    if error_types:
        total = sum(e["count"] for e in error_types)
        top = error_types[0]
        if total >= 3 and top["share"] >= 30:
            add(top["share"] / 10 + 2, f"最常見的失誤：{top['name']}",
                f"在你 {total} 次失誤／大錯／錯失中，有 {top['count']} 次（{top['share']}%）屬於這一類。",
                TYPE_ADVICE[top["type"]])

    phases = {p: v for p, v in by_phase.items() if v["moves"] >= 15 and v["acc"] is not None}
    if len(phases) >= 2:
        worst_p = min(phases, key=lambda p: phases[p]["acc"])
        best_p = max(phases, key=lambda p: phases[p]["acc"])
        gap = phases[best_p]["acc"] - phases[worst_p]["acc"]
        if gap >= 4:
            advice = {
                "opening": "開局階段就落後：挑 1～2 套固定的開局，把前 8～10 步的主線和常見陷阱弄熟。",
                "middlegame": "中局最容易出錯：多做戰術題，並練習在每步前列出對方的威脅。",
                "endgame": "殘局是相對弱項：學基本殘局（王兵殘局、車兵殘局、主動王的運用），把優勢穩穩收下。",
            }[worst_p]
            add(gap / 2 + 1, f"{PHASE_NAMES[worst_p]}是你最弱的階段",
                f"{PHASE_NAMES[worst_p]}準確度 {phases[worst_p]['acc']}%，"
                f"{PHASE_NAMES[best_p]}則是 {phases[best_p]['acc']}%；"
                f"{PHASE_NAMES[worst_p]}的失誤率 {phases[worst_p]['errorRate']}%。", advice)

    low, normal = tp["low"], tp["normal"]
    if low["moves"] >= 10 and normal["moves"] >= 10 and low["errorRate"] and normal["errorRate"] is not None:
        ratio = low["errorRate"] / max(normal["errorRate"], 1)
        if ratio >= 1.5 and low["errorRate"] >= 5:
            add(ratio + 1.5, "時間緊迫時明顯變差",
                f"剩不到 30 秒（或 10% 時間）時，失誤率是 {low['errorRate']}%，平常只有 {normal['errorRate']}%"
                f"（約 {ratio:.1f} 倍）；你有 {low['moves']} 步是在時間緊迫下走的。",
                "開局和簡單局面走快一點，把時間留給關鍵局面；平常可以多下有加秒的時間制。")

    if conv["winningGames"] >= 3:
        rate = conv["converted"] / conv["winningGames"]
        if rate < 0.75:
            add((1 - rate) * 10, "優勢局收不下來",
                f"有 {conv['winningGames']} 盤曾經大幅領先（勝率 80% 以上），最後只贏了 {conv['converted']} 盤，"
                f"{conv['thrown']} 盤和棋或輸掉。",
                "領先時先求穩：交換子力、消除對方的反擊，不必找最華麗的贏法；並避免在優勢局面花太多時間。")

    w, b = by_color["white"], by_color["black"]
    if w["games"] >= 3 and b["games"] >= 3 and w["acc"] is not None and b["acc"] is not None:
        weak, strong = ("black", "white") if b["acc"] < w["acc"] else ("white", "black")
        gap_acc = by_color[strong]["acc"] - by_color[weak]["acc"]
        gap_score = (by_color[strong]["score"] or 0) - (by_color[weak]["score"] or 0)
        if gap_acc >= 5 or gap_score >= 20:
            name = {"white": "執白", "black": "執黑"}
            add(gap_acc / 2 + gap_score / 20, f"{name[weak]}時表現較差",
                f"{name[weak]}準確度 {by_color[weak]['acc']}%、得分率 {by_color[weak]['score']}%；"
                f"{name[strong]}則是 {by_color[strong]['acc']}%、{by_color[strong]['score']}%。",
                f"檢查{name[weak]}時用的開局，考慮換一套更熟悉、局面更穩的體系。")

    bpg = overall["blunderPerGame"]
    if bpg >= 0.8:
        add(bpg * 3, f"大錯偏多：平均每盤 {bpg} 次",
            "一次大錯通常就足以輸棋；減少大錯是最快的進步方式。",
            "養成走棋前的固定檢查：①對方上一步想幹嘛？②我這步走完，對方有沒有將軍、吃子、威脅？")

    if overall["missPerGame"] >= 0.4:
        add(overall["missPerGame"] * 4, "對手失誤時常常沒抓住",
            f"平均每盤 {overall['missPerGame']} 次「錯失」：對手剛走錯，你卻沒有懲罰。",
            "對手走完一步後先問：「他剛剛留下了什麼弱點？」特別留意沒有保護的子和暴露的王。")

    out.sort(key=lambda x: -x["weight"])
    for x in out:
        del x["weight"]
    return out[:6]
