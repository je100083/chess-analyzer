"""十維能力雷達圖：和同一批對局裡的對手比較。

每一維都量一個「越低越好」的數字（平均損失或失誤率），你和對手用完全相同的算法。
分數 = 100 × 對手的數字 ÷（你的數字 + 對手的數字）：
50 = 和對手一樣；67 = 你的失誤只有對手的一半；33 = 你的失誤是對手的兩倍。
"""
import io
import random

import chess
import chess.pgn

from errors import error_type, phase_of

AXES = [
    # key, 名稱, 分組, 單位說明, 最少樣本數（雙方各自）
    ("knowledge", "開局知識", "開局", "在開局庫裡每步平均損失的勝率（脫譜才算）", 60),
    ("response", "開局應變", "開局", "對方先脫譜後，接下來 3 步平均損失的勝率", 30),
    ("alertness", "戰術敏銳度", "戰術", "對方剛走錯時，沒有抓住的比例", 30),
    ("calculation", "戰術計算", "戰術", "中局只有一步好棋時，沒有找到的比例", 25),
    ("defence", "防守能力", "戰術", "局面還沒落後時，漏看對方戰術的比例", 100),
    ("positional", "局面理解", "局面", "平靜局面裡每步平均損失的勝率", 100),
    ("endgame", "殘局能力", "局面", "殘局每步平均損失的勝率", 60),
    ("time", "時間管理", "實戰", "勝負未定時，時間緊迫的失誤率是平常的幾倍", 40),
    ("conversion", "優勢轉換", "實戰", "大幅領先時每步平均損失的勝率", 60),
    ("resistance", "劣勢抵抗", "實戰", "明顯落後時，每步平均丟掉剩餘勝率的比例", 60),
]
OPENING_AXES = ("knowledge", "response")  # 只分析開局的對局也能用
MIN_GAMES = 8        # 一維至少要有這麼多盤提供資料
MAX_SPREAD = 15      # 誤差範圍（±）超過這個就當作資料不足
ERROR_LOSS = 10      # 失誤
MISSED_LOSS = 5      # 關鍵局面裡，損失這麼多就算沒找到
LOSS_CAP = 40        # 單一步最多算這麼多，避免一步大錯決定整維
RESPONSE_MOVES = 3


def _loss(m):
    return min(m["loss"], LOSS_CAP)


def radar_game(rec, user):
    """一盤棋裡雙方在各維的 (壞的總量, 次數)；時間管理另外記緊迫／充裕兩組。"""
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
                add(side, "alertness", 1 if m["loss"] >= MISSED_LOSS else 0)
            elif phase == "middlegame" and gap is not None and gap >= 10 and not recapture:
                add(side, "calculation", 1 if m["loss"] >= MISSED_LOSS else 0)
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
            if 3 <= wp <= 25:
                add(side, "resistance", min(1.0, m["loss"] / wp))
            clock = node.clock() if base else None
            # 勝負已定的局面怎麼走都不太掉勝率，而且常常正是時間緊迫的時候，要排除
            if clock is not None and 15 <= wp <= 85:
                low = clock < 30 or clock < base * 0.1
                add(side, "timeLow" if low else "timeNormal", 1 if bad_move else 0)
            # 輔助數字用：尖銳局面（一步之差就差很多）與平靜局面的失誤率
            if gap is not None:
                add(side, "sharp" if gap >= 10 else "calm", 1 if bad_move else 0)
            add(side, "acc", judge["acc"])
        last = m
        last_capture = capture

    def elo(color):
        try:
            return int(h.get("WhiteElo" if color == chess.WHITE else "BlackElo", ""))
        except ValueError:
            return None

    return {"full": full, "hasGaps": all("gap" in p for p in positions),
            "me": out["me"], "opp": out["opp"], "myElo": elo(me), "oppElo": elo(not me)}


def _totals(games, side, axis):
    bad = n = 0
    for g in games:
        s = g[side].get(axis)
        if s:
            bad += s[0]
            n += s[1]
    return bad, n


def _value(games, side, axis):
    """這一維的原始數字（越低越好）；沒有資料回傳 None。
    加入少量雙方共同的平均當作先驗，避免樣本少時出現 0 或極端值。"""
    if axis == "time":
        low, normal = _rate(games, side, "timeLow"), _rate(games, side, "timeNormal")
        return None if low is None or normal is None else low / normal
    return _rate(games, side, axis)


PRIOR = 5


def _rate(games, side, axis):
    bad, n = _totals(games, side, axis)
    other_bad, other_n = _totals(games, "opp" if side == "me" else "me", axis)
    if not n or not (bad + other_bad):
        return None
    mean = (bad + other_bad) / (n + other_n)
    return (bad + PRIOR * mean) / (n + PRIOR)


def _score(games, axis):
    mine, theirs = _value(games, "me", axis), _value(games, "opp", axis)
    if mine is None or theirs is None:
        return None
    return 100 * theirs / (mine + theirs)


def _spread(games, axis, rounds=200):
    """以「整盤」為單位重抽樣，估計分數的誤差範圍（約 80% 區間的一半）。"""
    rng = random.Random(7)  # 固定種子，同樣的資料每次結果一樣
    scores = []
    for _ in range(rounds):
        s = _score([rng.choice(games) for _ in games], axis)
        if s is not None:
            scores.append(s)
    if len(scores) < rounds * 0.8:
        return None
    scores.sort()
    return (scores[int(len(scores) * 0.9)] - scores[int(len(scores) * 0.1)]) / 2


def _per100(games, side, axis):
    bad, n = _totals(games, side, axis)
    return round(100 * bad / n, 1) if n else None


def build_radar(games):
    """games：radar_game() 的結果。"""
    games = [g for g in games if g]
    full = [g for g in games if g["full"]]
    axes = []
    for key, name, group, unit, need in AXES:
        pool = games if key in OPENING_AXES else full
        source = "timeLow" if key == "time" else key
        used = [g for g in pool if g["me"].get(source) or g["opp"].get(source)]
        n_me, n_opp = _totals(pool, "me", source)[1], _totals(pool, "opp", source)[1]
        axis = {"key": key, "name": name, "group": group, "unit": unit, "games": len(used),
                "n": n_me, "nOpp": n_opp, "need": need, "score": None, "spread": None,
                "mine": None, "theirs": None}
        if len(used) >= MIN_GAMES and min(n_me, n_opp) >= need:
            score, spread = _score(pool, key), _spread(pool, key)
            if score is not None and spread is not None:
                axis["spread"] = round(spread, 1)
                scale = 100 if key in ("alertness", "calculation", "defence", "resistance") else 1
                axis["mine"] = round(_value(pool, "me", key) * scale, 2)
                axis["theirs"] = round(_value(pool, "opp", key) * scale, 2)
                if spread <= MAX_SPREAD:
                    axis["score"] = round(score, 1)
        axes.append(axis)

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
        "games": len(games),
        "fullGames": len(full),
        "missingGaps": sum(not g["hasGaps"] for g in full),
        "myElo": mean([g["myElo"] for g in games]),
        "oppElo": mean([g["oppElo"] for g in games]),
        "sharp": {side: {"sharp": _per100(full, side, "sharp"), "calm": _per100(full, side, "calm")}
                  for side in ("me", "opp")},
        "stability": {"me": stability("me"), "opp": stability("opp")},
    }


# ---------- 兩位棋手對比 ----------

def build_compare(games_a, games_b):
    """兩位棋手用同一個基準算分，才能放在同一張圖上比。

    build_radar 的分數是和「自己的對手」比，不同程度的人都可能是 50，不能直接互比。
    這裡的基準是兩人所有對局（含雙方對手）的平均，兩人的對局各占一半：
    分數 = 100 × 基準 ÷（自己的數字 + 基準）。"""
    sides = {"a": [g for g in games_a if g], "b": [g for g in games_b if g]}
    rng = random.Random(7)
    axes = []
    for key, name, group, unit, need in AXES:
        cols = ("timeLow", "timeNormal") if key == "time" else (key,)
        scale = 100 if key in ("alertness", "calculation", "defence", "resistance") else 1
        rows, enough, base = {}, {}, []
        out = {"key": key, "name": name, "group": group, "unit": unit, "need": need,
               "diff": None, "diffSpread": None, "better": None}
        for s, games in sides.items():
            pool = games if key in OPENING_AXES else [g for g in games if g["full"]]
            rows[s] = [[v for c in cols for v in g["me"].get(c, (0, 0))] for g in pool]
            used = sum(1 for r in rows[s] if r[1])
            n = sum(r[1] for r in rows[s])
            enough[s] = used >= MIN_GAMES and n >= need
            out[s] = {"score": None, "spread": None, "value": None, "n": n, "games": used}
            if enough[s]:
                rates = []
                for c in cols:
                    (b1, n1), (b2, n2) = _totals(pool, "me", c), _totals(pool, "opp", c)
                    rates.append((b1 + b2) / (n1 + n2) if n1 + n2 else 0)
                base.append(rates)
        base = [sum(r) / len(r) for r in zip(*base)]
        samples = {}
        if base and all(base):
            base_value = base[0] / base[1] if len(base) == 2 else base[0]

            def value(sample):
                total = [sum(c) for c in zip(*sample)]
                rates = [(total[2 * i] + PRIOR * r) / (total[2 * i + 1] + PRIOR) for i, r in enumerate(base)]
                if len(rates) == 1:
                    return rates[0]
                return rates[0] / rates[1] if rates[1] else None

            def score(v):
                return 100 * base_value / (v + base_value)

            for s in sides:
                v = value(rows[s]) if enough[s] else None
                if v is None:
                    continue
                boot = [value(rng.choices(rows[s], k=len(rows[s]))) for _ in range(300)]
                samples[s] = [score(x) for x in boot if x is not None]
                if len(samples[s]) < 240:
                    continue
                spread = _half_range(samples[s])
                out[s].update(value=round(v * scale, 2), spread=round(spread, 1))
                if spread <= MAX_SPREAD:
                    out[s]["score"] = round(score(v), 1)
        if out["a"]["score"] is not None and out["b"]["score"] is not None:
            diff = out["a"]["score"] - out["b"]["score"]
            spread = _half_range([x - y for x, y in zip(samples["a"], samples["b"])])
            out["diff"], out["diffSpread"] = round(diff, 1), round(spread, 1)
            # 同時比 10 項很容易誤報。把同一個人的棋隨機分兩半來比，1.5 倍每項約有 7% 誤報，所以用 2 倍
            if abs(diff) > spread * 2:
                out["better"] = "a" if diff > 0 else "b"
        axes.append(out)

    def mean(values):
        values = [v for v in values if v is not None]
        return round(sum(values) / len(values)) if values else None

    return {"axes": axes, **{s: {
        "games": len(games),
        "fullGames": sum(g["full"] for g in games),
        "missingGaps": sum(g["full"] and not g["hasGaps"] for g in games),
        "elo": mean(g["myElo"] for g in games),
        "oppElo": mean(g["oppElo"] for g in games),
    } for s, games in sides.items()}}


def _half_range(values):
    """約 80% 區間的一半。"""
    values = sorted(values)
    return (values[int(len(values) * 0.9)] - values[int(len(values) * 0.1)]) / 2
