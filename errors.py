"""判斷一步棋屬於哪個階段、失誤屬於哪一類。"""
import chess

from opening_report import OPENING_PLIES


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
