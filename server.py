"""本機 Stockfish 棋譜分析伺服器。

執行：python server.py   （或直接雙擊 start.bat）
然後用瀏覽器打開 http://127.0.0.1:8765
"""
import atexit
import datetime
import hashlib
import io
import json
import math
import os
import sys
import threading
import time
import webbrowser
from pathlib import Path

import chess
import chess.engine
import chess.pgn
from flask import Flask, Response, jsonify, request

from report import OPENING_PLIES, SHORT_PLIES, build_report, compare_players

BASE = Path(__file__).resolve().parent
ENGINE_PATH = os.environ.get(
    "STOCKFISH_PATH",
    str(BASE.parent / "stockfish" / "stockfish-windows-x86-64-universal.exe"),
)
# 預設留一個執行緒給系統與瀏覽器
THREADS = int(os.environ.get("SF_THREADS", max(1, (os.cpu_count() or 2) - 1)))
HASH_MB = int(os.environ.get("SF_HASH", 256))
PORT = int(os.environ.get("PORT", 8765))
# 每個局面最多算幾秒。有些殘局就算深度不高，要搜尋的變化也會暴增，沒有上限會卡住
GAME_SECONDS = float(os.environ.get("SF_GAME_SECONDS", 15))   # 分析單一盤棋
BATCH_SECONDS = float(os.environ.get("SF_BATCH_SECONDS", 5))  # 批次分析

app = Flask(__name__, static_folder=str(BASE / "static"), static_url_path="")

_engine = None
_engine_name = ""
_lock = threading.Lock()


def get_engine():
    global _engine, _engine_name
    if _engine is None:
        _engine = chess.engine.SimpleEngine.popen_uci(ENGINE_PATH)
        _engine.configure({"Threads": THREADS, "Hash": HASH_MB})
        _engine_name = _engine.id.get("name", "Stockfish")
    return _engine


class Stopped(Exception):
    """使用者按了停止。"""


class Canceller:
    """讓別的執行緒可以立刻中斷正在跑的搜尋，不必等目前的局面算完。"""

    def __init__(self):
        self._guard = threading.Lock()
        self._search = None
        self.cancelled = False

    def attach(self, search):
        with self._guard:
            self._search = search
            if self.cancelled and search is not None:
                search.stop()

    def cancel(self):
        with self._guard:
            self.cancelled = True
            if self._search is not None:
                self._search.stop()


def _search(board, limit, multipv, cancel):
    with get_engine().analysis(board, limit, multipv=multipv) as search:
        if cancel:
            cancel.attach(search)
        try:
            search.wait()
        finally:
            if cancel:
                cancel.attach(None)
    if cancel and cancel.cancelled:
        raise Stopped  # 算到一半的結果不能用
    return search.multipv


def analyse(board, depth, multipv=2, seconds=GAME_SECONDS, cancel=None):
    """分析單一局面，回傳前 multipv 個候選著法的資訊（list）。
    算到指定深度或 seconds 秒就停，先到先算。引擎若當掉會自動重啟一次。"""
    global _engine
    limit = chess.engine.Limit(depth=depth, time=seconds)
    with _lock:
        try:
            return _search(board, limit, multipv, cancel)
        except (chess.engine.EngineTerminatedError, chess.engine.EngineError):
            _engine = None
            return _search(board, limit, multipv, cancel)


# 持續分析用另一個引擎行程，不會跟整盤分析互搶
_live_engine = None
_live_lock = threading.Lock()
_live_token = [0]
_live_token_lock = threading.Lock()


def get_live_engine():
    global _live_engine
    if _live_engine is None:
        _live_engine = chess.engine.SimpleEngine.popen_uci(ENGINE_PATH)
        _live_engine.configure({"Threads": THREADS, "Hash": HASH_MB})
    return _live_engine


@atexit.register
def _shutdown():
    for eng in (_engine, _live_engine):
        if eng is not None:
            try:
                eng.quit()
            except Exception:
                pass


# ---------- 開局資料庫 ----------

BOOK_NAMES = {}   # 局面(EPD) → "ECO 開局名稱"
BOOK_EPDS = set()  # 所有開局路線上出現過的局面


def load_book():
    """讀入開局資料庫；解析結果快取在 openings/.cache.json，TSV 有變動才重新解析。"""
    files = sorted((BASE / "openings").glob("*.tsv"))
    stamp = [[f.name, f.stat().st_size, int(f.stat().st_mtime)] for f in files]
    cache = BASE / "openings" / ".cache.json"
    try:
        data = json.loads(cache.read_text(encoding="utf-8"))
        if data.get("stamp") == stamp:
            BOOK_NAMES.update(data["names"])
            BOOK_EPDS.update(data["epds"])
            return
    except (OSError, ValueError, KeyError):
        pass
    _parse_book(files)
    try:
        cache.write_text(json.dumps({"stamp": stamp, "names": BOOK_NAMES, "epds": sorted(BOOK_EPDS)},
                                    ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def _parse_book(files):
    for f in files:
        with open(f, encoding="utf-8") as fh:
            next(fh, None)  # 標題列
            for line in fh:
                parts = line.rstrip("\n").split("\t")
                if len(parts) < 3:
                    continue
                eco, name, pgn = parts[:3]
                b = chess.Board()
                try:
                    for tok in pgn.split():
                        if tok[0].isdigit():  # 回合數 "1."
                            continue
                        b.push_san(tok)
                        BOOK_EPDS.add(b.epd())
                except ValueError:
                    continue
                BOOK_NAMES.setdefault(b.epd(), f"{eco} {name}")


def game_over_text(board):
    if board.is_checkmate():
        return "將死，" + ("黑方勝" if board.turn == chess.WHITE else "白方勝")
    if board.is_stalemate():
        return "逼和"
    if board.is_insufficient_material():
        return "子力不足，和棋"
    if board.is_seventyfive_moves():
        return "75 步規則，和棋"
    if board.is_fivefold_repetition():
        return "五次重複，和棋"
    return None


# ---------- 評分換算 ----------

def win_pct_from_cp(cp):
    """Lichess 使用的分數 → 勝率公式（白方視角，0~100）。"""
    return 50 + 50 * (2 / (1 + math.exp(-0.00368208 * cp)) - 1)


def score_of(board, info):
    """回傳 (分數 dict, 白方勝率)。分數一律以白方視角表示。"""
    if board.is_checkmate():
        winner = "black" if board.turn == chess.WHITE else "white"
        return {"mate": 0, "winner": winner}, (100.0 if winner == "white" else 0.0)
    if info is None:  # 和棋結束（逼和、子力不足等）
        return {"cp": 0}, 50.0
    s = info["score"].white()
    if s.is_mate():
        m = s.mate()
        return {"mate": m}, (100.0 if m > 0 else 0.0)
    cp = s.score()
    return {"cp": cp}, win_pct_from_cp(cp)


def classify(loss, played_best):
    """Chess.com 的期望得分損失門檻（這裡以勝率 % 表示）：
    最佳 = 引擎首選；極佳 < 2；良好 2–5；不精確 5–10；失誤 10–20；大錯 ≥ 20。"""
    if played_best:
        return "best"
    if loss >= 20:
        return "blunder"
    if loss >= 10:
        return "mistake"
    if loss >= 5:
        return "inaccuracy"
    if loss >= 2:
        return "good"
    return "excellent"


PIECE_VALUE = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3,
               chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 0}


def material_at_risk(board, color):
    """輪到對手走時，color 方「被吃掉會虧」的最大子力價值。
    只看對手合法的吃子：沒保護的子算全價，有保護但被較低價值的子攻擊則算差額。"""
    captures = {}
    for m in board.legal_moves:
        if board.is_capture(m) and not board.is_en_passant(m):
            v = PIECE_VALUE[board.piece_type_at(m.from_square)]
            captures[m.to_square] = min(v, captures.get(m.to_square, 99))
    worst = 0
    for sq, cheapest in captures.items():
        piece = board.piece_at(sq)
        if piece is None or piece.color != color or piece.piece_type in (chess.PAWN, chess.KING):
            continue
        value = PIECE_VALUE[piece.piece_type]
        defended = bool(board.attackers(color, sq))
        risk = value - cheapest if defended else value
        worst = max(worst, risk)
    return worst


def is_sacrifice(before, move):
    """這步是否把子力送給對方吃（淨虧至少 1 分，例如輕子換兵、交換犧牲）。"""
    if move.promotion:
        return False
    if before.is_en_passant(move):
        gained = 1
    else:
        p = before.piece_at(move.to_square)
        gained = PIECE_VALUE[p.piece_type] if p else 0
    after = before.copy(stack=False)
    after.push(move)
    if after.is_checkmate():
        return False
    return material_at_risk(after, before.turn) - gained >= 1


def move_accuracy(loss):
    """Lichess 的單步準確度公式。"""
    return max(0.0, min(100.0, 103.1668 * math.exp(-0.04354 * loss) - 3.1669))


def judge_move(i, before, move, last_move, prev, wp_after, wps, classes, captures, book=False):
    """依 Chess.com 的分類方式判定第 i 步。

    prev：走這步之前那個局面的分析結果（勝率、首選、次選勝率、合法著法數）。
    勝率都換成「走這步的人」的視角再比較。
    """
    mover = before.turn
    pov = (lambda w: w) if mover == chess.WHITE else (lambda w: 100 - w)
    wp_before = pov(prev["wp"])
    wp_now = pov(wp_after)
    loss = max(0.0, wp_before - wp_now)
    played_best = prev["best_uci"] is not None and move.uci() == prev["best_uci"]

    if book:
        cls = "book"
    elif prev["legal"] == 1:
        cls = "forced"
    else:
        cls = classify(loss, played_best)
        if cls in ("best", "excellent"):
            # 妙著 !!：最佳或幾乎最佳，而且是犧牲子力，走完後局面不差
            if wp_now >= 50 and is_sacrifice(before, move):
                cls = "brilliant"
            # 好棋 !：只有這步能維持局面，次佳著法會差很多（單純吃回子不算）
            elif played_best and prev["second_wp"] is not None:
                gap = wp_before - pov(prev["second_wp"])
                recapture = (last_move is not None and captures[i - 1]
                             and before.is_capture(move)
                             and move.to_square == last_move.to_square)
                if gap >= 15 and not recapture:
                    cls = "great"
        elif cls in ("mistake", "blunder"):
            # 錯失 ✕：對手剛犯錯，你卻沒抓住機會，只是回到原本的局面
            if i >= 2 and classes[i - 1] in ("mistake", "blunder") and wp_now >= pov(wps[i - 2]) - 3:
                cls = "miss"

    show_better = cls in ("inaccuracy", "mistake", "blunder", "miss")
    return {
        "cls": cls,
        "loss": round(loss, 1),
        "acc": round(move_accuracy(loss), 1),
        "betterSan": prev["best_san"] if show_better else None,
        "betterUci": prev["best_uci"] if show_better else None,
    }


def pv_to_san(board, pv, limit=12):
    b = board.copy(stack=False)
    out = []
    for mv in pv[:limit]:
        if mv not in b.legal_moves:
            break
        out.append(b.san(mv))
        b.push(mv)
    return out


def read_games(text):
    stream = io.StringIO(text)
    games = []
    while True:
        g = chess.pgn.read_game(stream)
        if g is None:
            break
        games.append(g)
    return games


def ndjson(obj):
    return json.dumps(obj, ensure_ascii=False) + "\n"


# ---------- 分析紀錄（存在 cache/ 資料夾，每盤棋一個 JSON） ----------

CACHE_DIR = Path(os.environ.get("ANALYZER_CACHE", BASE / "cache"))
OPENING_DIR = CACHE_DIR / "openings"  # 只分析了開局的對局
CHECK_DIR = CACHE_DIR / "checks"      # 常犯失誤的深度複查結果
ANALYSIS_VERSION = 3  # 判定規則改變時加一，舊紀錄就會自動重新分析


def game_key(game):
    """以起始局面 + 著法判斷是不是同一盤棋（不管標頭怎麼寫）。"""
    text = game.board().fen() + "|" + " ".join(m.uci() for m in game.mainline_moves())
    return hashlib.sha1(text.encode()).hexdigest()[:20]


def load_record(key, folder=None):
    if not all(c in "0123456789abcdef" for c in key):
        return None
    try:
        data = json.loads(((folder or CACHE_DIR) / f"{key}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if data.get("version") == ANALYSIS_VERSION else None


def best_opening_depth(key):
    """這盤棋的開局部分分析到多深（整盤分析或只分析開局，取較深的）；沒有就回傳 None。"""
    depths = [r["depth"] for r in (load_record(key), load_record(key, OPENING_DIR)) if r]
    return max(depths) if depths else None


def save_record(key, game, depth, positions, folder=None):
    folder = folder or CACHE_DIR
    folder.mkdir(parents=True, exist_ok=True)
    h = game.headers
    opening = next((p.get("opening") for p in reversed(positions) if p.get("opening")), None)
    record = {
        "version": ANALYSIS_VERSION,
        "key": key,
        "depth": depth,
        "saved": datetime.datetime.now().isoformat(timespec="seconds"),
        "white": h.get("White", "?"),
        "black": h.get("Black", "?"),
        "result": h.get("Result", "*"),
        "date": h.get("Date", ""),
        "event": h.get("Event", ""),
        "opening": opening,
        "plies": len(positions) - 1,
        "pgn": str(game),
        "positions": positions,
    }
    tmp = folder / f"{key}.tmp"
    tmp.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    tmp.replace(folder / f"{key}.json")


_opening_evals = {}  # (局面, 深度) → 引擎結果；同樣的開局局面在很多盤都會出現，不必重算


def analyse_opening(board, depth, **search):
    k = (board.epd(), depth)
    if k not in _opening_evals:
        if len(_opening_evals) > 20000:
            _opening_evals.clear()
        _opening_evals[k] = analyse(board, depth, **search)
    return _opening_evals[k]


def iter_analysis(game, depth, opening_only=False, **search):
    """逐一分析對局的每個局面，yield 每個局面的結果；全部跑完才存檔。
    中途停止（generator 被關閉）就不存。opening_only 只分析前 OPENING_PLIES 個半步。
    search 是傳給 analyse() 的時間上限等設定。"""
    moves = list(game.mainline_moves())
    partial = opening_only and len(moves) > OPENING_PLIES
    if partial:
        moves = moves[:OPENING_PLIES]
    board = game.board()
    positions = []
    wps = []            # 每個局面的白方勝率
    classes = [None]    # 每步的判定（index = 步數）
    captures = [False]  # 每步是否為吃子
    prev = None
    in_book = True
    opening = BOOK_NAMES.get(board.epd())
    for i in range(len(moves) + 1):
        before = None
        is_book = False
        if i > 0:
            before = board.copy(stack=False)
            captures.append(before.is_capture(moves[i - 1]))
            board.push(moves[i - 1])
            epd = board.epd()
            # 書本著法：從開局一路都在開局資料庫裡
            in_book = in_book and epd in BOOK_EPDS
            is_book = in_book
            opening = BOOK_NAMES.get(epd, opening)
        if board.is_game_over():
            multi = []
        elif opening_only:
            multi = analyse_opening(board, depth, **search)
        else:
            multi = analyse(board, depth, **search)
        info = multi[0] if multi else None
        score, wp = score_of(board, info)
        second_wp = score_of(board, multi[1])[1] if len(multi) > 1 else None
        pv = info.get("pv", []) if info else []
        pv_san = pv_to_san(board, pv)
        msg = {
            "type": "pos",
            "i": i,
            "score": score,
            "wp": round(wp, 2),
            "bestUci": pv[0].uci() if pv else None,
            "best": pv_san[0] if pv_san else None,
            "pv": pv_san,
            "depth": info.get("depth") if info else None,
            "opening": opening,
            "gap": None if second_wp is None else round(abs(wp - second_wp), 1),
        }
        wps.append(wp)
        if i > 0 and prev is not None:
            msg["judge"] = judge_move(i, before, moves[i - 1], moves[i - 2] if i >= 2 else None, prev, wp,
                                      wps, classes, captures, book=is_book)
            classes.append(msg["judge"]["cls"])
        prev = {
            "wp": wp,
            "second_wp": second_wp,
            "best_uci": msg["bestUci"],
            "best_san": msg["best"],
            "legal": board.legal_moves.count(),
        }
        positions.append(msg)
        yield msg
    save_record(game_key(game), game, depth, positions, OPENING_DIR if partial else None)


GAP_DEPTH = 12


def needs_gaps(rec):
    """舊紀錄沒有存「最佳與次佳著法的勝率差」。"""
    return any("gap" not in p for p in rec["positions"])


def iter_fill_gaps(rec, **search):
    """只補算舊紀錄缺的 gap（淺層就夠），原本較深的分析結果都保留。"""
    game = chess.pgn.read_game(io.StringIO(rec["pgn"]))
    board = game.board()
    moves = list(game.mainline_moves())
    for i, pos in enumerate(rec["positions"]):
        if i > 0:
            board.push(moves[i - 1])
        if "gap" not in pos:
            pos["gap"] = None
            if not board.is_game_over() and board.legal_moves.count() > 1:
                multi = analyse(board, GAP_DEPTH, **search)
                if len(multi) > 1:
                    best = multi[0].get("pv", [None])[0]
                    gap = abs(score_of(board, multi[0])[1] - score_of(board, multi[1])[1])
                    # 淺層和原本的首選不同，表示不只一步可走
                    pos["gap"] = round(gap, 1) if best and best.uci() == pos["bestUci"] else 0.0
        yield i
    rec["gapDepth"] = GAP_DEPTH
    tmp = CACHE_DIR / f"{rec['key']}.tmp"
    tmp.write_text(json.dumps(rec, ensure_ascii=False), encoding="utf-8")
    tmp.replace(CACHE_DIR / f"{rec['key']}.json")


# ---------- Chess.com 抓棋譜 ----------

CHESSCOM_UA = "chess-analyzer/1.0 (local personal analysis tool)"


def chesscom_get(url):
    import urllib.request
    import urllib.error
    req = urllib.request.Request(url, headers={"User-Agent": CHESSCOM_UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            raise LookupError("找不到這個 Chess.com 帳號") from e
        raise RuntimeError(f"Chess.com 回應錯誤（HTTP {e.code}），請稍後再試") from e
    except urllib.error.URLError as e:
        raise RuntimeError(f"連不上 Chess.com：{e.reason}") from e


def user_result(code):
    """Chess.com 的結果代碼 → win / draw / loss"""
    if code == "win":
        return "win"
    if code in ("agreed", "repetition", "stalemate", "insufficient", "50move", "timevsinsufficient"):
        return "draw"
    return "loss"


MAX_GAMES = 300  # 一次最多抓幾盤；改的話 static/chesscom.js 的 CC_MAX_GAMES 也要改


@app.get("/api/chesscom/games")
def api_chesscom_games():
    """抓某帳號最近 N 盤標準西洋棋對局（可篩選時間制）。"""
    user = request.args.get("user", "").strip().lower()
    if not user or not all(c.isalnum() or c in "-_" for c in user):
        return jsonify({"error": "請輸入正確的 Chess.com 帳號"}), 400
    count = max(1, min(MAX_GAMES, request.args.get("count", 20, type=int)))
    tc = request.args.get("tc", "all")
    try:
        archives = chesscom_get(f"https://api.chess.com/pub/player/{user}/games/archives").get("archives", [])
        picked = []
        for url in reversed(archives):  # 從最新的月份往回找
            month = chesscom_get(url).get("games", [])
            for g in reversed(month):
                if g.get("rules") != "chess" or not g.get("pgn"):
                    continue
                if tc != "all" and g.get("time_class") != tc:
                    continue
                game = chess.pgn.read_game(io.StringIO(g["pgn"]))
                plies = sum(1 for _ in game.mainline_moves()) if game else 0
                if plies <= SHORT_PLIES:  # 太短的不算在盤數裡，往前遞補
                    continue
                picked.append((g, game, plies))
                if len(picked) >= count:
                    break
            if len(picked) >= count:
                break
    except LookupError as e:
        return jsonify({"error": str(e)}), 404
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 502

    out = []
    for g, game, plies in picked:
        mine = "white" if g["white"]["username"].lower() == user else "black"
        opp = g["black" if mine == "white" else "white"]
        key = game_key(game)
        rec = load_record(key)
        out.append({
            "key": key,
            "url": g.get("url"),
            "end": g.get("end_time"),
            "timeClass": g.get("time_class"),
            "color": mine,
            "result": user_result(g[mine]["result"]),
            "myRating": g[mine].get("rating"),
            "opponent": opp["username"],
            "oppRating": opp.get("rating"),
            "opening": (g.get("eco") or "").rsplit("/", 1)[-1].replace("-", " "),
            "plies": plies,
            "cached": rec["depth"] if rec else None,
            "cachedOpening": best_opening_depth(key),
            "pgn": g["pgn"],
        })
    return jsonify({"user": user, "games": out})


# ---------- 背景批次分析 ----------

_batch = {"running": False, "stop": False, "total": 0, "done": 0, "analyzed": 0,
          "current": None, "ply": 0, "plies": 0, "errors": [], "user": None, "compare": None}
_batch_lock = threading.Lock()
_batch_cancel = Canceller()


def batch_worker(pgns, depth, opening_only, cancel):
    search = {"seconds": BATCH_SECONDS, "cancel": cancel}
    try:
        for pgn in pgns:
            if _batch["stop"]:
                break
            game = chess.pgn.read_game(io.StringIO(pgn))
            if game is None or not any(True for _ in game.mainline_moves()):
                _batch["done"] += 1
                continue
            key = game_key(game)
            rec = load_record(key)
            have = best_opening_depth(key) if opening_only else (rec["depth"] if rec else None)
            done_before = bool(have and have >= depth)
            fill = done_before and not opening_only and needs_gaps(rec)
            if done_before and not fill:  # 分析過了
                _batch["done"] += 1
                continue
            h = game.headers
            _batch["current"] = f'{h.get("White", "?")} vs {h.get("Black", "?")}'
            plies = sum(1 for _ in game.mainline_moves())
            _batch["plies"] = min(plies, OPENING_PLIES) if opening_only else plies
            _batch["ply"] = 0
            try:
                gen = (iter_fill_gaps(rec, **search) if fill else
                       (m["i"] for m in iter_analysis(game, depth, opening_only, **search)))
                for i in gen:
                    _batch["ply"] = i
                    if _batch["stop"]:
                        gen.close()  # 不存半盤的結果
                        return
                _batch["analyzed"] += 1
            except Stopped:
                return  # 不存半盤的結果
            except Exception as e:
                _batch["errors"].append(f'{_batch["current"]}：{e}')
            _batch["done"] += 1
    finally:
        _batch["running"] = False
        _batch["current"] = None


@app.post("/api/batch")
def api_batch_start():
    global _batch_cancel
    data = request.get_json(force=True, silent=True) or {}
    pgns = [p for p in data.get("pgns", []) if isinstance(p, str)]
    depth = max(6, min(30, int(data.get("depth", 12) or 12)))
    opening_only = data.get("scope") == "opening"
    with _batch_lock:
        if _batch["running"]:
            return jsonify({"error": "已經有批次分析在進行中"}), 409
        _batch.update({"running": True, "stop": False, "total": len(pgns), "done": 0, "analyzed": 0,
                       "current": None, "ply": 0, "plies": 0, "errors": [], "user": data.get("user"),
                       "compare": data.get("compare"),  # 棋手對比的設定，重新整理網頁後接回進度用
                       "depth": depth, "scope": "opening" if opening_only else "full"})
        _batch_cancel = Canceller()
        threading.Thread(target=batch_worker, args=(pgns, depth, opening_only, _batch_cancel), daemon=True).start()
    return jsonify(_batch)


@app.get("/api/batch")
def api_batch_status():
    return jsonify(_batch)


@app.post("/api/batch/stop")
def api_batch_stop():
    with _batch_lock:
        _batch["stop"] = True
        _batch_cancel.cancel()
    return jsonify(_batch)


@app.get("/api/report")
def api_report():
    """某位玩家在所有已分析對局中的弱點統計。"""
    user = request.args.get("user", "").strip()
    if not user:
        return jsonify({"error": "請輸入帳號"}), 400
    tc = request.args.get("tc", "all")
    limit = int(request.args.get("limit", 0) or 0) or None

    return jsonify(build_report(records_of([user], CACHE_DIR), records_of([user], OPENING_DIR), user, tc, limit))


def records_of(users, folder):
    """folder 裡有這些玩家的所有分析紀錄。"""
    names = {u.lower() for u in users}
    recs = (load_record(f.stem, folder) for f in (folder.glob("*.json") if folder.exists() else []))
    return [r for r in recs if r and names & {str(r.get("white", "")).lower(), str(r.get("black", "")).lower()}]


@app.get("/api/compare")
def api_compare():
    """兩位棋手的十維雷達圖對比，只用已經分析過的對局。"""
    users = [request.args.get(k, "").strip() for k in ("a", "b")]
    if not all(users):
        return jsonify({"error": "請輸入兩個帳號"}), 400
    if users[0].lower() == users[1].lower():
        return jsonify({"error": "兩個帳號相同，請輸入不同的棋手"}), 400
    limit = max(0, request.args.get("limit", 0, type=int)) or None
    return jsonify(compare_players(records_of(users, CACHE_DIR), records_of(users, OPENING_DIR),
                                   users, request.args.get("tc", "all"), limit))


CHECK_DEPTH = 18


@app.post("/api/opening/verify")
def api_opening_verify():
    """用較深的深度複查某個局面的著法，避免把淺層分析的誤差當成失誤。"""
    data = request.get_json(force=True, silent=True) or {}
    try:
        board = chess.Board(data.get("fen", ""))
        moves = [chess.Move.from_uci(u) for u in data.get("moves", [])[:5]]
    except (ValueError, TypeError, AttributeError):
        return jsonify({"error": "局面或著法格式錯誤"}), 400
    if not moves or any(m not in board.legal_moves for m in moves):
        return jsonify({"error": "著法不合法"}), 400
    text = f"{CHECK_DEPTH}|{board.epd()}|" + " ".join(sorted(m.uci() for m in moves))
    path = CHECK_DIR / (hashlib.sha1(text.encode()).hexdigest()[:20] + ".json")
    try:
        return jsonify(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass

    def pov(wp):
        return wp if board.turn == chess.WHITE else 100 - wp

    info = analyse(board, CHECK_DEPTH, multipv=1)[0]
    best_wp = pov(score_of(board, info)[1])
    pv = info.get("pv", [])
    result = {"depth": CHECK_DEPTH, "bestUci": pv[0].uci() if pv else None, "line": pv_to_san(board, pv, 6),
              "bestWp": round(best_wp, 1), "moves": {}}
    for m in moves:
        after = board.copy(stack=False)
        after.push(m)
        reply = None if after.is_game_over() else analyse(after, CHECK_DEPTH, multipv=1)[0]
        wp = pov(score_of(after, reply)[1])
        result["moves"][m.uci()] = {
            "loss": 0.0 if m.uci() == result["bestUci"] else round(max(0.0, best_wp - wp), 1),
            "wp": round(wp, 1),
            "line": pv_to_san(after, reply.get("pv", []) if reply else [], 5),  # 對方會怎麼懲罰
        }
    CHECK_DIR.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return jsonify(result)


# ---------- 路由 ----------

@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.get("/api/info")
def api_info():
    get_engine()
    return jsonify({"engine": _engine_name, "threads": THREADS, "hash": HASH_MB})


@app.post("/api/games")
def api_games():
    data = request.get_json(force=True, silent=True) or {}
    games = read_games(data.get("pgn", ""))
    out = []
    for g in games:
        h = g.headers
        out.append({
            "white": h.get("White", "?"),
            "black": h.get("Black", "?"),
            "result": h.get("Result", "*"),
            "date": h.get("Date", ""),
            "event": h.get("Event", ""),
            "plies": sum(1 for _ in g.mainline_moves()),
        })
        key = game_key(g)
        rec = load_record(key)
        out[-1]["key"] = key
        out[-1]["cached"] = {"depth": rec["depth"], "saved": rec["saved"]} if rec else None
    return jsonify({"games": out})


@app.get("/api/history")
def api_history():
    """所有存過的分析紀錄，最新的在前面。"""
    items = []
    for f in CACHE_DIR.glob("*.json") if CACHE_DIR.exists() else []:
        rec = load_record(f.stem)
        if not rec:
            continue
        items.append({k: rec.get(k) for k in
                      ("key", "depth", "saved", "white", "black", "result", "date", "event", "opening", "plies")})
    items.sort(key=lambda x: x["saved"] or "", reverse=True)
    return jsonify({"items": items})


@app.get("/api/history/<key>")
def api_history_get(key):
    rec = load_record(key) or load_record(key, OPENING_DIR)
    if not rec:
        return jsonify({"error": "找不到這筆紀錄"}), 404
    return jsonify({"pgn": rec["pgn"], "depth": rec["depth"]})


@app.delete("/api/history/<key>")
def api_history_delete(key):
    if load_record(key) is None:
        return jsonify({"error": "找不到這筆紀錄"}), 404
    (CACHE_DIR / f"{key}.json").unlink(missing_ok=True)
    return jsonify({"ok": True})


@app.post("/api/analyze")
def api_analyze():
    data = request.get_json(force=True, silent=True) or {}
    games = read_games(data.get("pgn", ""))
    idx = int(data.get("game", 0) or 0)
    depth = max(6, min(30, int(data.get("depth", 18) or 18)))
    if not games:
        return jsonify({"error": "讀不到任何棋譜，請確認是 PGN 格式。"}), 400
    if not 0 <= idx < len(games):
        return jsonify({"error": "找不到指定的對局。"}), 400

    game = games[idx]
    moves = list(game.mainline_moves())
    if not moves:
        msg = "這盤棋譜沒有任何著法。"
        if game.errors:
            msg += f"（解析錯誤：{game.errors[0]}）"
        return jsonify({"error": msg}), 400

    start = game.board()
    meta_moves = []
    b = start.copy()
    for mv in moves:
        san = b.san(mv)
        b.push(mv)
        meta_moves.append({"san": san, "uci": mv.uci(), "fen": b.fen()})

    key = game_key(game)
    record = None if data.get("force") else load_record(key)
    if record and record["depth"] < depth:
        record = None  # 這次要求更深，重新分析

    def generate():
        yield ndjson({
            "type": "meta",
            "key": key,
            "headers": dict(game.headers),
            "startFen": start.fen(),
            "moves": meta_moves,
            "depth": record["depth"] if record else depth,
            "cached": {"depth": record["depth"], "saved": record["saved"]} if record else None,
            "errors": [str(e) for e in game.errors],
        })
        if record:  # 直接讀先前的分析紀錄
            for p in record["positions"]:
                yield ndjson(p)
            yield ndjson({"type": "done"})
            return
        try:
            for msg in iter_analysis(game, depth):
                yield ndjson(msg)
            yield ndjson({"type": "done", "saved": True})
        except Exception as e:  # 讓前端看得到錯誤訊息
            yield ndjson({"type": "error", "error": f"分析中斷：{e}"})

    return Response(
        generate(),
        mimetype="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/position")
def api_position():
    """某局面的所有合法著法（含走完後的 FEN 與 SAN）、開局名稱、是否已結束。"""
    try:
        board = chess.Board(request.args.get("fen", ""))
    except ValueError:
        return jsonify({"error": "FEN 格式錯誤"}), 400
    legal = []
    for m in board.legal_moves:
        san = board.san(m)
        board.push(m)
        legal.append({"uci": m.uci(), "san": san, "fen": board.fen()})
        board.pop()
    return jsonify({
        "legal": legal,
        "opening": BOOK_NAMES.get(board.epd()),
        "inBook": board.epd() in BOOK_EPDS,
        "over": game_over_text(board),
    })


def sse(obj):
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


@app.get("/api/live")
def api_live():
    """持續分析（無限深度），用 Server-Sent Events 每 0.3 秒推送一次目前結果。
    同一時間只跑一個：新的請求進來，舊的會自動停止。"""
    try:
        board = chess.Board(request.args.get("fen", ""))
    except ValueError:
        return jsonify({"error": "FEN 格式錯誤"}), 400
    multipv = max(1, min(5, int(request.args.get("multipv", 3) or 3)))
    fen = board.fen()
    with _live_token_lock:
        _live_token[0] += 1
        my = _live_token[0]

    def generate():
        over = game_over_text(board)
        if over:
            score, wp = score_of(board, None)
            yield sse({"fen": fen, "over": over, "depth": 0, "lines": [], "score": score, "wp": wp})
            return
        with _live_lock:  # 等上一個持續分析停下來
            if _live_token[0] != my:
                return
            with get_live_engine().analysis(board, multipv=multipv) as an:
                last = None
                last_sent = time.time()
                while _live_token[0] == my:
                    time.sleep(0.3)
                    infos = [x for x in an.multipv if x.get("pv")]
                    if not infos:
                        continue
                    lines = []
                    for x in infos:
                        score, wp = score_of(board, x)
                        lines.append({
                            "score": score,
                            "wp": round(wp, 2),
                            "uci": x["pv"][0].uci(),
                            "pv": pv_to_san(board, x["pv"], 16),
                        })
                    top = infos[0]
                    payload = {
                        "fen": fen,
                        "depth": top.get("depth"),
                        "seldepth": top.get("seldepth"),
                        "nps": top.get("nps"),
                        "nodes": top.get("nodes"),
                        "time": top.get("time"),
                        "lines": lines,
                    }
                    key = json.dumps(payload["lines"]) + str(payload["depth"])
                    if key != last or time.time() - last_sent > 2:
                        last, last_sent = key, time.time()
                        yield sse(payload)  # 用戶端斷線時這裡會丟例外，analysis 隨之停止

    return Response(
        generate(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


if __name__ == "__main__":
    if not Path(ENGINE_PATH).exists():
        print(f"找不到 Stockfish 引擎：{ENGINE_PATH}")
        print("請確認 stockfish 資料夾位置，或設定環境變數 STOCKFISH_PATH。")
        sys.exit(1)
    get_engine()
    load_book()
    print(f"開局資料庫：{len(BOOK_NAMES)} 個開局")
    url = f"http://127.0.0.1:{PORT}"
    print(f"{_engine_name}  |  Threads={THREADS}  Hash={HASH_MB}MB")
    print(f"棋譜分析網頁：{url}   （關閉這個視窗即可停止）")
    if "--no-browser" not in sys.argv:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    app.run(host="127.0.0.1", port=PORT, threaded=True)
