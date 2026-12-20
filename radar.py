"""十維能力雷達圖：絕對分數，以 Chess.com 等級分為尺。

每一維量一個「越低越好」的數字（平均損失或失誤率），和同一批對局裡的對手比，
再用 calibration.py 的曲線（等級分越高，失誤會少多少；快棋、閃電棋分開）換算成「相當於幾分的棋手」：
分數 = 25 + 等級分 ÷ 40，也就是 1000 分的棋手 = 50、2000 分 = 75、3000 分 = 100。
"""
import io
import math

import chess
import chess.pgn

from calibration import KNEE, SLOPES, STYLE_SD, WITHIN
from errors import error_type, phase_of, time_class_of

AXES = [
    # key, 名稱, 分組, 單位說明, 最少樣本數
    ("knowledge", "開局知識", "開局", "在開局庫裡每步平均損失的勝率（脫譜才算）", 60),
    ("response", "開局應變", "開局", "對方先脫譜後，接下來 5 步平均損失的勝率", 30),
    ("alertness", "戰術敏銳度", "戰術", "對方剛走錯時，你這步平均損失的勝率", 30),
    ("calculation", "戰術計算", "戰術", "只有一步好棋時，平均損失的勝率", 25),
    ("defence", "防守能力", "戰術", "局面還沒落後時，漏看對方戰術的比例", 100),
    ("positional", "局面理解", "局面", "平靜局面裡每步平均損失的勝率", 100),
    ("endgame", "殘局能力", "局面", "殘局每步平均損失的勝率", 60),
    ("time", "時間管理", "實戰", "勝負未定而時間緊迫時，每步平均損失的勝率", 40),
    ("conversion", "優勢轉換", "實戰", "大幅領先時每步平均損失的勝率", 60),
    ("resistance", "劣勢抵抗", "實戰", "落後時，一步就丟掉一半以上剩餘勝率的比例", 60),
]
RATE_AXES = ("defence", "resistance")        # 單位是比例，其他是平均損失
OPENING_AXES = ("knowledge", "response")     # 只分析開局的對局也能用
MIN_GAMES = 8        # 一維至少要有這麼多盤提供資料
ERROR_LOSS = 10      # 失誤
MISSED_LOSS = 5      # 損失超過這個才判斷失誤類型
LOSS_CAP = 40        # 單一步最多算這麼多，避免一步大錯決定整維
RESPONSE_MOVES = 5


def _loss(m):
    return min(m["loss"], LOSS_CAP)


def radar_game(rec, user):
    """一盤棋裡雙方在各維的 [壞的總量, 次數]。"""
    game = chess.pgn.read_game(io.StringIO(rec["pgn"]))
    if game is None:
        return None
    h = game.headers
    if h.get("White", "").lower() == user.lower():
        me = chess.WHITE
    elif h.get("Black", "").lower() == user.lower():
        me = chess.BLACK
    else:
        return None
    positions = rec["positions"]
    total = sum(1 for _ in game.mainline_moves())
    full = len(positions) - 1 >= total
    tc = h.get("TimeControl", "")
    try:
        base = int(tc.split("+")[0]) if "/" not in tc else None
    except ValueError:
        base = None

    out = {side: {} for side in ("me", "opp")}

    def add(side, axis, bad):
        s = out[side].setdefault(axis, [0.0, 0])
        s[0] += bad
        s[1] += 1

    board = game.board()
    in_book = True
    response_left = {chess.WHITE: 0, chess.BLACK: 0}
    last = None           # 上一步的資料（對方走的）
    last_capture = None   # 上一步吃子的格子
    for j, node in enumerate(game.mainline(), start=1):
        if j >= len(positions):
            break
        before = board.copy(stack=False)
        mover = board.turn
        board.push(node.move)
        judge = positions[j].get("judge")
        if not judge:
            in_book, last, last_capture = False, None, None
            continue
        side = "me" if mover == me else "opp"
        pos = positions[j - 1]
        wp = pos["wp"] if mover == chess.WHITE else 100 - pos["wp"]
        m = {"loss": judge["loss"]}
        cls = judge["cls"]
        capture = node.move.to_square if before.is_capture(node.move) else None

        # 開局知識：局面還在開局庫裡，看脫譜的代價
        if in_book:
            add(side, "knowledge", 0 if cls == "book" else _loss(m))
            if cls != "book":
                in_book = False
                response_left[not mover] = RESPONSE_MOVES  # 對方要開始自己應對
        elif response_left[mover] > 0:
            response_left[mover] -= 1
            if cls != "forced":
                add(side, "response", _loss(m))

        if full and cls not in ("book", "forced"):
            best = chess.Move.from_uci(pos["bestUci"]) if pos.get("bestUci") else None
            gap = pos.get("gap")
            phase = phase_of(before, j - 1)
            bad_move = m["loss"] >= ERROR_LOSS
            etype = (error_type(cls, before, board, pos, positions[j], mover)
                     if m["loss"] >= MISSED_LOSS else None)
            tactical = etype in ("hung_piece", "allowed_tactic", "allowed_mate")
            recapture = best is not None and best.to_square == last_capture and before.is_capture(best)
            opp_erred = last is not None and last["loss"] >= ERROR_LOSS

            if opp_erred and not recapture:
                add(side, "alertness", _loss(m))
            elif gap is not None and gap >= 10 and not recapture:
                add(side, "calculation", _loss(m))
            if wp >= 35:
                add(side, "defence", 1 if tactical and bad_move else 0)
            quiet = (best is not None and not before.is_capture(best) and not before.gives_check(best)
                     and not opp_erred and gap is not None and gap < 5)
            if quiet and phase != "endgame" and 20 <= wp <= 80 and not tactical:
                add(side, "positional", _loss(m))
            if phase == "endgame" and 5 <= wp <= 95:
                add(side, "endgame", _loss(m))
            if 80 <= wp <= 99:
                add(side, "conversion", _loss(m))
            if 5 <= wp <= 35:
                add(side, "resistance", 1 if m["loss"] >= wp / 2 else 0)
            clock = node.clock() if base else None
            # 勝負已定的局面怎麼走都不太掉勝率，而且常常正是時間緊迫的時候，要排除
            if clock is not None and 15 <= wp <= 85:
                if clock < 30 or clock < base * 0.1:
                    add(side, "time", _loss(m))
            # 輔助數字用：尖銳局面（一步之差就差很多）與平靜局面的失誤率
            if gap is not None:
                add(side, "sharp" if gap >= 10 else "calm", 1 if bad_move else 0)
            add(side, "acc", judge["acc"])
            if 5 <= wp <= 95:
                add(side, "overall", _loss(m))
        last = m
        last_capture = capture

    def elo(color):
        try:
            return int(h.get("WhiteElo" if color == chess.WHITE else "BlackElo", ""))
        except ValueError:
            return None

    return {"full": full, "hasGaps": all("gap" in p for p in positions),
            "timeClass": time_class_of(tc), "me": out["me"], "opp": out["opp"], "myElo": elo(me), "oppElo": elo(not me)}


def _totals(games, side, axis):
    bad = n = 0
    for g in games:
        s = g[side].get(axis)
        if s:
            bad += s[0]
            n += s[1]
    return bad, n


# ---------- 換算成絕對分數 ----------

SKILL_SD = 300    # 同一個人的單項能力和整體等級分通常差這麼多（標準差）；資料少時靠它往等級分收斂
MIN_WEIGHT = 0.15  # 資料的份量低於這個比例，分數幾乎只是在重複等級分，當作資料不足
PRIOR = 5
OVERALL_MOVES = 200  # 整體水準至少要這麼多步
OVERALL_WIDTH = 800  # 區間比這個寬就沒有意義，當作資料不足
Z80 = 1.28


def _curve(key, rows):
    """這些對局適用的 (KNEE 以下的斜率, 以上的斜率, 相對誤差)。快棋和閃電棋分開校準；混在一起時依步數加權。"""
    weights = {}
    for r in rows:
        # 子彈棋和每日棋沒有校準資料，用最接近的
        group = "blitz" if r[6] in ("blitz", "bullet") else "rapid"
        weights[group] = weights.get(group, 0) + r[1] + r[4]
    total = sum(weights.values())
    return tuple(sum(w * SLOPES[g][key][i] for g, w in weights.items()) / total for i in range(3))


def _level(elo, curve):
    """這個等級分的失誤量（取對數，以 KNEE 為 0）。"""
    return (elo - KNEE) * curve[elo >= KNEE] / 1000


def _elo_at(level, curve):
    """_level 的反函數。"""
    return KNEE + 1000 * level / curve[level <= 0]


def to_score(elo):
    return max(0.0, min(100.0, 25 + elo / 40))


def _measure(games, key, need):
    """某位玩家的失誤量相當於幾分的棋手；games 是 radar_game() 的結果，資料不足時沒有 level。

    以對手的等級分當基準：等級分 = 對手的等級分 + 你比對手少失誤多少（用 calibration.py 的曲線換算）。
    不直接拿自己的失誤量去查表，因為同樣等級分，對局複雜時雙方失誤都會變多；
    時間制、分析深度和引擎設定也會影響。和同一批對局裡的對手比，這些會互相抵銷。"""
    rows = [(*g["me"].get(key, (0, 0)), g["myElo"], *g["opp"].get(key, (0, 0)), g["oppElo"], g["timeClass"])
            for g in games if (key in g["me"] or key in g["opp"]) and g["myElo"] and g["oppElo"]]
    bad, n, opp_bad, opp_n = (sum(r[i] for r in rows) for i in (0, 1, 3, 4))
    out = {"games": len(rows), "n": min(n, opp_n)}
    if len(rows) < MIN_GAMES or min(n, opp_n) < need or not bad + opp_bad:
        return out
    mean = (bad + opp_bad) / (n + opp_n)
    mine, theirs = (bad + PRIOR * mean) / (n + PRIOR), (opp_bad + PRIOR * mean) / (opp_n + PRIOR)
    rating = sum(r[1] * r[2] for r in rows) / n
    opp_rating = sum(r[4] * r[5] for r in rows) / opp_n
    curve = _curve(key, rows)
    start = _level(opp_rating, curve)
    level = start + math.log(mine / theirs) / WITHIN[key]  # 失誤量相當於幾分的棋手（對數）
    # 誤差：以盤為單位的變異（同一盤雙方的失誤會互相影響，要一起算），加上曲線本身的誤差
    var = sum(((r[0] - mine * r[1]) / (mine * n) - (r[3] - theirs * r[4]) / (theirs * opp_n)) ** 2 for r in rows)
    var = max(var / WITHIN[key] ** 2 + ((level - start) * curve[2]) ** 2, 1e-4)
    expected = theirs * math.exp(WITHIN[key] * (_level(rating, curve) - start))  # 和你同分的棋手在這些對局裡的水準
    return out | {"level": level, "var": var, "curve": curve, "rating": rating, "value": mine, "expected": expected}


def _rate_axis(games, key, need):
    """一維的分數：在自己的等級分附近修正，資料越少越靠近等級分。"""
    m = _measure(games, key, need)
    out = {"games": m["games"], "n": m["n"], "need": need, "score": None, "spread": None, "elo": None,
           "rating": None, "z": None, "value": None, "expected": None}
    if "level" not in m:
        return out
    level, var, curve, rating = m["level"], m["var"], m["curve"], m["rating"]
    # 先假設單項能力在自己的等級分附近，再用資料修正（貝氏估計）；曲線有轉折，所以逐點加總
    logs = [(rating + d, -d * d / (2 * SKILL_SD ** 2) - (_level(rating + d, curve) - level) ** 2 / (2 * var))
            for d in range(-5 * SKILL_SD, 5 * SKILL_SD + 1, 20)]
    top = max(w for _, w in logs)
    points = [(e, math.exp(w - top)) for e, w in logs]
    total = sum(w for _, w in points)
    elo = sum(e * w for e, w in points) / total
    sd = math.sqrt(sum((e - elo) ** 2 * w for e, w in points) / total)
    scale = 100 if key in RATE_AXES else 1
    out.update(value=round(scale * m["value"], 2), expected=round(scale * m["expected"], 2), rating=round(rating))
    out["spread"] = round(Z80 * sd / 40, 1)
    if sd ** 2 <= (1 - MIN_WEIGHT) * SKILL_SD ** 2:
        out.update(elo=round(elo), score=round(to_score(elo), 1),
                   z=round((_level(rating, curve) - level) / math.sqrt(var), 2))
    return out


def _overall(games):
    """整體等級分推估與 80% 區間，只看著法品質。

    和各維的分數不同，不往自己的等級分靠攏，才能拿來和實際等級分對照。"""
    games = [g for g in games if g["full"]]
    m = _measure(games, "overall", OVERALL_MOVES)
    out = {"games": m["games"], "elo": None, "low": None, "high": None, "rating": None, "verdict": None,
           "mixed": len({g["timeClass"] for g in games}) > 1}
    if "level" not in m:
        return out
    noise = Z80 * math.sqrt(m["var"])
    elo = _elo_at(m["level"], m["curve"])
    low = elo - math.hypot(elo - _elo_at(m["level"] + noise, m["curve"]), Z80 * STYLE_SD)
    high = elo + math.hypot(_elo_at(m["level"] - noise, m["curve"]) - elo, Z80 * STYLE_SD)
    if high - low > OVERALL_WIDTH:
        return out
    ratings = [g["myElo"] for g in games if g["myElo"]]
    rating = round(sum(ratings) / len(ratings))
    elo, low, high = (max(100, int(round(v, -1))) for v in (elo, low, high))
    return out | {"elo": elo, "low": low, "high": high, "rating": rating,
                  "verdict": "above" if low > rating else "below" if high < rating else "match"}


def _rate_axes(games):
    full = [g for g in games if g["full"]]
    return [_rate_axis(games if key in OPENING_AXES else full, key, need) for key, _, _, _, need in AXES]


def _labels(axis):
    key, name, group, unit, _ = axis
    return {"key": key, "name": name, "group": group, "unit": unit}


def _per100(games, side, axis):
    bad, n = _totals(games, side, axis)
    return round(100 * bad / n, 1) if n else None


def build_radar(games):
    """games：radar_game() 的結果。"""
    games = [g for g in games if g]
    full = [g for g in games if g["full"]]
    axes = []
    for axis, result in zip(AXES, _rate_axes(games)):
        # 單項明顯高於或低於自己的等級分（同時看 10 項很容易誤報，用約 98% 的標準）
        clear = result["score"] is not None and abs(result["z"]) > 2.3
        axes.append(_labels(axis) | result | {
            "level": ("strong" if result["z"] > 0 else "weak") if clear else None})

    def mean(values):
        values = [v for v in values if v is not None]
        return round(sum(values) / len(values)) if values else None

    def stability(side):
        accs = [g[side]["acc"][0] / g[side]["acc"][1] for g in full
                if g[side].get("acc") and g[side]["acc"][1] >= 10]
        if len(accs) < MIN_GAMES:
            return None
        avg = sum(accs) / len(accs)
        return round((sum((a - avg) ** 2 for a in accs) / (len(accs) - 1)) ** 0.5, 1)

    return {
        "axes": axes,
        "overall": _overall(games),
        "games": len(games),
        "fullGames": len(full),
        "missingGaps": sum(not g["hasGaps"] for g in full),
        "myElo": mean([g["myElo"] for g in games]),
        "myScore": _rating_score(games),
        "oppElo": mean([g["oppElo"] for g in games]),
        "sharp": {side: {"sharp": _per100(full, side, "sharp"), "calm": _per100(full, side, "calm")}
                  for side in ("me", "opp")},
        "stability": {"me": stability("me"), "opp": stability("opp")},
    }


def _rating_score(games):
    elos = [g["myElo"] for g in games if g["myElo"]]
    return round(to_score(sum(elos) / len(elos)), 1) if elos else None


# ---------- 兩位棋手對比 ----------

def build_compare(games_a, games_b):
    """兩位棋手各自的絕對分數；同一把尺，所以可以直接比。"""
    sides = {"a": [g for g in games_a if g], "b": [g for g in games_b if g]}
    axes = []
    for axis, a, b in zip(AXES, _rate_axes(sides["a"]), _rate_axes(sides["b"])):
        out = _labels(axis) | {"a": a, "b": b, "diff": None, "better": None}
        if a["score"] is not None and b["score"] is not None:
            out["diff"] = round(a["score"] - b["score"], 1)
            # 同時比 10 項很容易誤報，差距要超過合併誤差（80% 範圍）的 2 倍才說誰較好
            if abs(out["diff"]) > 2 * math.hypot(a["spread"], b["spread"]):
                out["better"] = "a" if out["diff"] > 0 else "b"
        axes.append(out)

    def mean(values):
        values = [v for v in values if v is not None]
        return round(sum(values) / len(values)) if values else None

    overall = {s: _overall(games) for s, games in sides.items()}
    a, b = overall["a"], overall["b"]
    better = None
    if a["elo"] and b["elo"]:
        gap = a["elo"] - b["elo"]
        error = math.hypot(a["elo"] - a["low"], b["high"] - b["elo"]) if gap > 0 else \
            math.hypot(a["high"] - a["elo"], b["elo"] - b["low"])
        if abs(gap) > 1.53 * error:  # 80% 區間換成 95% 的標準
            better = "a" if gap > 0 else "b"

    return {"axes": axes, "overallBetter": better, **{s: {
        "overall": overall[s],
        "games": len(games),
        "fullGames": sum(g["full"] for g in games),
        "missingGaps": sum(g["full"] and not g["hasGaps"] for g in games),
        "elo": mean(g["myElo"] for g in games),
        "oppElo": mean(g["oppElo"] for g in games),
        "ratingScore": _rating_score(games),
    } for s, games in sides.items()}}
