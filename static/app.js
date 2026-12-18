'use strict';

const $ = (s) => document.querySelector(s);
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };

// 書本圖示（Lucide book-open，ISC 授權）
const BOOK_ICON = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/></svg>';

// 與 Chess.com 相同的分類
const CLS = {
  book:       { label: '書本',   sym: BOOK_ICON },
  brilliant:  { label: '妙著',   sym: '!!' },
  great:      { label: '好棋',   sym: '!' },
  best:       { label: '最佳',   sym: '★' },
  excellent:  { label: '極佳',   sym: '✓' },
  good:       { label: '良好',   sym: '' },
  forced:     { label: '唯一著', sym: '□' },
  inaccuracy: { label: '不精確', sym: '?!' },
  mistake:    { label: '失誤',   sym: '?' },
  miss:       { label: '錯失',   sym: '✕' },
  blunder:    { label: '大錯',   sym: '??' },
};
const CHART_DOT = ['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder'];
const SUMMARY_KEYS = ['book', 'brilliant', 'great', 'best', 'inaccuracy', 'mistake', 'miss', 'blunder'];

// 棋盤配色（淺格, 深格）
const BOARD_THEMES = {
  brown:  { name: '經典棕', light: '#f0d9b5', dark: '#b58863' },
  green:  { name: '草地綠', light: '#eeeed2', dark: '#769656' },
  blue:   { name: '海灣藍', light: '#dee3e6', dark: '#8ca2ad' },
  ice:    { name: '冰晶',   light: '#e8f0f7', dark: '#7d9fbd' },
  purple: { name: '薰衣草', light: '#ece4f3', dark: '#9b7fb6' },
  coral:  { name: '珊瑚',   light: '#f6e4d3', dark: '#d1876b' },
  olive:  { name: '橄欖木', light: '#e6dcbf', dark: '#8b8a5a' },
  gray:   { name: '石板灰', light: '#dadada', dark: '#9a9a9a' },
  night:  { name: '夜間',   light: '#9aa6b5', dark: '#56627a' },
};
const PIECE_SETS = {
  cburnett: 'Cburnett（經典）', merida: 'Merida', alpha: 'Alpha', california: 'California',
  maestro: 'Maestro', staunty: 'Staunty', companion: 'Companion', tatiana: 'Tatiana',
  pixel: 'Pixel（像素）', unicode: '文字符號',
};

// 音效組（mp3 來自 Lichess；check: 是否有獨立的將軍音效）
const SOUND_SETS = {
  standard:   { name: '標準',       check: false },
  woodland:   { name: '森林木質',   check: true },
  piano:      { name: '鋼琴',       check: true },
  nes:        { name: '8-bit 復古', check: true },
  sfx:        { name: '遊戲音效',   check: true },
  futuristic: { name: '未來感',     check: true },
  lisp:       { name: '口技人聲',   check: true },
  synth:      { name: '合成敲擊',   check: true },
  off:        { name: '關閉',       check: false },
};

const prefs = { board: 'brown', pieces: 'cburnett', soundSet: 'standard', volume: 0.8, lines: 3 };
try {
  const saved = JSON.parse(localStorage.getItem('chess-analyzer-prefs') || '{}');
  if (BOARD_THEMES[saved.board]) prefs.board = saved.board;
  if (PIECE_SETS[saved.pieces]) prefs.pieces = saved.pieces;
  if (SOUND_SETS[saved.soundSet]) prefs.soundSet = saved.soundSet;
  else if (saved.sound === false) prefs.soundSet = 'off';
  if (saved.volume >= 0 && saved.volume <= 1) prefs.volume = saved.volume;
  if (saved.lines >= 1 && saved.lines <= 5) prefs.lines = saved.lines;
} catch { /* 無法讀取就用預設 */ }

const state = {
  ready: false,                 // 棋盤區是否已顯示
  startFen: START_FEN, moves: [], pos: [], headers: {},
  cur: 0, flipped: false, controller: null, done: false,
  variation: null,              // { base: 對局第幾步, moves: [{san, uci, fen}] }
  varIdx: 0,                    // 0 = 在變化的起點（= 對局第 base 步）
  legal: null, legalFen: null, posInfo: null,
  selected: null,
  live: { on: false, es: null, fen: null, lines: 0, data: null, doneFen: null },
};

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------------- 局面工具 ---------------- */

function fenAt(i) { return i === 0 ? state.startFen : state.moves[i - 1].fen; }
function inVar() { return !!state.variation && state.varIdx > 0; }
function currentFen() { return inVar() ? state.variation.moves[state.varIdx - 1].fen : fenAt(state.cur); }
function currentLastMove() {
  if (inVar()) return state.variation.moves[state.varIdx - 1];
  return state.cur > 0 ? state.moves[state.cur - 1] : null;
}

function parseBoard(fen) {
  return fen.split(' ')[0].split('/').map((row) => {
    const out = [];
    for (const ch of row) {
      if (/\d/.test(ch)) for (let k = 0; k < +ch; k++) out.push(null);
      else out.push(ch);
    }
    return out;
  }); // [0] = 第 8 橫列
}

/** 在 fen 局面之後第 k 個半步（0 起算）的回合數與是否為白方 */
function plyMeta(fen, k) {
  const p = fen.split(' ');
  const off = k + (p[1] === 'b' ? 1 : 0);
  return { no: (+p[5] || 1) + Math.floor(off / 2), white: off % 2 === 0 };
}
/** 對局第 j 步（1 起算） */
function moveMeta(j) { return plyMeta(state.startFen, j - 1); }

function fmtScore(s) {
  if (!s) return '';
  if (s.mate !== undefined) {
    if (s.mate === 0) return s.winner === 'white' ? '1-0' : '0-1';
    return (s.mate > 0 ? '+M' : '-M') + Math.abs(s.mate);
  }
  const v = s.cp / 100;
  return (v > 0 ? '+' : '') + v.toFixed(2);
}

/** 把 SAN 序列加上回合數，例如 "14... Qe6 15. Bxd7+" */
function sanLine(fen, sans) {
  return sans.map((san, k) => {
    const m = plyMeta(fen, k);
    if (m.white) return `${m.no}. ${san}`;
    return (k === 0 ? `${m.no}... ` : '') + san;
  }).join(' ');
}

/** 目前畫面局面的評估：持續分析優先，其次是整盤分析的結果 */
function evalNow() {
  const fen = currentFen();
  const d = state.live.data;
  if (state.live.on && d && d.fen === fen) {
    if (d.lines.length) {
      const l = d.lines[0];
      return { score: l.score, wp: l.wp, bestUci: l.uci, depth: d.depth, live: true };
    }
    if (d.over) return { score: d.score, wp: d.wp, bestUci: null, depth: 0, live: true };
  }
  if (!inVar()) {
    const p = state.pos[state.cur];
    if (p) return { score: p.score, wp: p.wp, bestUci: p.bestUci, depth: p.depth, live: false };
  }
  return null;
}

/* ---------------- 棋盤繪製 ---------------- */

function pieceHtml(p, extraClass = '') {
  const w = p === p.toUpperCase();
  if (prefs.pieces === 'unicode') {
    return `<span class="pc ${w ? 'w' : 'b'} ${extraClass}">${GLYPH[p.toLowerCase()]}︎</span>`;
  }
  return `<img class="pc-img ${extraClass}" draggable="false" alt="" src="pieces/${prefs.pieces}/${w ? 'w' : 'b'}${p.toUpperCase()}.svg">`;
}

function render() {
  renderBoard();
  renderEvalBar();
  renderInfo();
  renderVar();
  renderMoves();
  renderChart();
  renderLive();
  ensureLegal();
  ensureLive();
}

function renderBoard() {
  const b = parseBoard(currentFen());
  const last = currentLastMove();
  const hl = last ? [last.uci.slice(0, 2), last.uci.slice(2, 4)] : [];
  const jd = !inVar() && state.cur > 0 && state.pos[state.cur] && state.pos[state.cur].judge;
  const judgeHere = jd && CLS[jd.cls].sym ? jd : null;
  const targets = state.selected && state.legal
    ? state.legal.filter((m) => m.uci.startsWith(state.selected)).map((m) => m.uci.slice(2, 4))
    : [];
  let html = '';
  for (let vr = 0; vr < 8; vr++) {
    for (let vf = 0; vf < 8; vf++) {
      const row = state.flipped ? 7 - vr : vr;
      const file = state.flipped ? 7 - vf : vf;
      const sq = 'abcdefgh'[file] + (8 - row);
      const light = (row + file) % 2 === 0;
      const p = b[row][file];
      let inner = p ? pieceHtml(p) : '';
      if (targets.includes(sq)) inner += `<span class="dot${p ? ' cap' : ''}"></span>`;
      if (vf === 0) inner += `<span class="coord rank">${8 - row}</span>`;
      if (vr === 7) inner += `<span class="coord file">${'abcdefgh'[file]}</span>`;
      if (judgeHere && sq === hl[1]) {
        inner += `<span class="sq-badge ${judgeHere.cls}">${CLS[judgeHere.cls].sym}</span>`;
      }
      const cls = ['sq', light ? 'light' : 'dark'];
      if (hl.includes(sq)) cls.push('hl');
      if (sq === state.selected) cls.push('sel');
      html += `<div class="${cls.join(' ')}" data-sq="${sq}">${inner}</div>`;
    }
  }
  $('#squares').innerHTML = html;
  renderArrows();
}

function sqCenter(sq, flipped = state.flipped) {
  const file = sq.charCodeAt(0) - 97;
  const rank = +sq[1];
  const x = flipped ? 7 - file : file;
  const y = flipped ? rank - 1 : 8 - rank;
  return [x + 0.5, y + 0.5];
}

function arrowSvg(uci, color, opacity, flipped) {
  if (!uci || uci.length < 4) return '';
  const [x1, y1] = sqCenter(uci.slice(0, 2), flipped);
  const [x2, y2] = sqCenter(uci.slice(2, 4), flipped);
  const dx = x2 - x1, dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  const ux = dx / len, uy = dy / len;
  const head = 0.42, hw = 0.26, sw = 0.16;
  const bx = x2 - ux * head, by = y2 - uy * head;
  const px = -uy, py = ux;
  const pts = [
    [x1 + px * sw / 2, y1 + py * sw / 2],
    [bx + px * sw / 2, by + py * sw / 2],
    [bx + px * hw, by + py * hw],
    [x2, y2],
    [bx - px * hw, by - py * hw],
    [bx - px * sw / 2, by - py * sw / 2],
    [x1 - px * sw / 2, y1 - py * sw / 2],
  ].map((p) => p.map((v) => v.toFixed(3)).join(',')).join(' ');
  return `<polygon points="${pts}" fill="${color}" opacity="${opacity}"/>`;
}

function renderArrows() {
  const ev = evalNow();
  let svg = '';
  // 持續分析開著時，第二條線用較淡的箭頭
  const d = state.live.data;
  if (state.live.on && d && d.fen === currentFen() && d.lines.length > 1) {
    svg += arrowSvg(d.lines[1].uci, '#2f6fd1', 0.35);
  }
  if (ev && ev.bestUci) svg += arrowSvg(ev.bestUci, '#2f6fd1', 0.8);
  $('#arrows').innerHTML = svg;
}

function renderEvalBar() {
  const ev = evalNow();
  const bar = $('#evalbar');
  bar.classList.toggle('flipped', state.flipped);
  const wp = ev ? ev.wp : 50;
  $('#evalfill').style.height = wp + '%';
  const t = $('#evaltext');
  t.textContent = ev ? fmtScore(ev.score).replace(/^\+/, '') : '';
  const whiteBottom = !state.flipped;
  const whiteLeads = wp >= 50;
  const atBottom = whiteLeads === whiteBottom;
  t.style.top = atBottom ? 'auto' : '4px';
  t.style.bottom = atBottom ? '4px' : 'auto';
  t.style.color = whiteLeads ? '#222' : '#eee';
}

/* ---------------- 側欄 ---------------- */

function accuracyOf(isWhite) {
  let sum = 0, n = 0;
  const counts = Object.fromEntries(SUMMARY_KEYS.map((k) => [k, 0]));
  for (let j = 1; j <= state.moves.length; j++) {
    const jd = state.pos[j] && state.pos[j].judge;
    if (!jd || moveMeta(j).white !== isWhite) continue;
    sum += jd.acc; n++;
    if (jd.cls in counts) counts[jd.cls]++;
  }
  return { acc: n ? sum / n : 0, n, counts };
}

function playerLine(color) {
  const h = state.headers;
  const name = color === 'white' ? h.White : h.Black;
  const elo = color === 'white' ? h.WhiteElo : h.BlackElo;
  const acc = accuracyOf(color === 'white');
  return `<span>${color === 'white' ? '○' : '●'} ${esc(name || (color === 'white' ? '白方' : '黑方'))}${elo ? ` (${esc(elo)})` : ''}</span>`
    + `<span class="acc">${acc.n ? `準確度 ${acc.acc.toFixed(1)}%` : ''}</span>`;
}

function renderSummary() {
  $('#playerTop').innerHTML = playerLine(state.flipped ? 'white' : 'black');
  $('#playerBottom').innerHTML = playerLine(state.flipped ? 'black' : 'white');
  if (!state.moves.length) {
    $('#summary').innerHTML = `<div class="pi-title">自由擺棋</div>
      <div class="muted">直接在棋盤上拖曳或點擊棋子走棋，引擎會持續分析目前局面。</div>`;
    return;
  }
  const row = (isWhite) => {
    const a = accuracyOf(isWhite);
    const name = isWhite ? state.headers.White : state.headers.Black;
    const c = a.counts;
    return `<div class="name">${isWhite ? '○' : '●'} ${esc(name || (isWhite ? '白方' : '黑方'))}</div>
      <div class="counts">${SUMMARY_KEYS.map((k) =>
        `<span class="cnt ${k}${c[k] ? '' : ' zero'}" title="${CLS[k].label}">${CLS[k].sym}<b>${c[k]}</b></span>`).join('')}
      </div>
      <div class="acc-val">${a.n ? a.acc.toFixed(1) + '%' : '–'}</div>`;
  };
  const h = state.headers;
  const lastOpening = [...state.pos].reverse().find((p) => p && p.opening);
  const sub = [h.Event, h.Date, h.Result].filter((x) => x && x !== '?' && x !== '????.??.??').map(esc).join(' · ');
  $('#summary').innerHTML = `
    ${sub ? `<div class="muted" style="margin-bottom:4px">${sub}</div>` : ''}
    ${lastOpening ? `<div class="opening" style="margin-bottom:8px">${esc(lastOpening.opening)}</div>` : ''}
    <div class="sum-grid">
      <div class="hdr">玩家</div><div class="hdr">書本 / 妙著 / 好棋 / 最佳 / 不精確 / 失誤 / 錯失 / 大錯</div><div class="hdr" style="text-align:right">準確度</div>
      ${row(true)}${row(false)}
    </div>`;
}

function currentOpening() {
  if (state.posInfo && state.posInfo.fen === currentFen() && state.posInfo.opening) return state.posInfo.opening;
  const p = state.pos[state.cur];
  return p ? p.opening : null;
}

function renderInfo() {
  const i = state.cur;
  const p = state.pos[i];
  let h = '';
  if (inVar()) {
    const v = state.variation;
    const m = plyMeta(fenAt(v.base), state.varIdx - 1);
    h += `<div class="pi-title">${state.moves.length ? '<span class="var-tag">變化</span>' : ''}${m.no}${m.white ? '.' : '...'} ${esc(v.moves[state.varIdx - 1].san)}</div>`;
  } else if (i === 0) {
    h += `<div class="pi-title">${state.moves.length ? '起始局面' : '目前局面'}</div>`;
  } else {
    const m = moveMeta(i);
    const mv = state.moves[i - 1];
    h += `<div class="pi-title">${m.no}${m.white ? '.' : '...'} ${esc(mv.san)}</div>`;
    if (p && p.judge) {
      const c = CLS[p.judge.cls];
      h += `<span class="badge ${p.judge.cls}">${c.sym ? c.sym + ' ' : ''}${c.label}</span>`;
      if (p.judge.betterSan) h += `較佳著法：<b>${esc(p.judge.betterSan)}</b>`;
      if (p.judge.cls !== 'book') {
        h += `<div class="muted" style="margin-top:6px;font-size:13px">勝率損失 ${p.judge.loss}% · 這步準確度 ${p.judge.acc}%</div>`;
      }
    }
  }
  const op = currentOpening();
  if (op) h += `<div class="opening">${esc(op)}</div>`;

  const over = state.posInfo && state.posInfo.fen === currentFen() ? state.posInfo.over : null;
  const ev = evalNow();
  if (over) {
    h += `<div class="eval-line"><b>${esc(over)}</b></div>`;
  } else if (ev) {
    h += `<div class="eval-line">評估：<span class="eval-num">${fmtScore(ev.score)}</span>`
      + ` <span class="muted">（深度 ${ev.depth ?? '–'}${ev.live ? '，持續分析中' : ''}）</span></div>`;
    if (!ev.live && p && p.pv && p.pv.length) {
      h += `<div class="pv"><span class="muted">引擎建議：</span>${esc(sanLine(fenAt(i), p.pv))}</div>`;
    }
  } else if (state.live.on) {
    h += `<div class="eval-line muted">分析中…</div>`;
  } else if (inVar()) {
    h += `<div class="eval-line muted">打開「持續分析」可以看到這個變化的評估。</div>`;
  } else if (state.moves.length) {
    h += `<div class="eval-line muted">${state.done ? '未分析' : '分析中…'}</div>`;
  }
  $('#posInfo').innerHTML = h;
}

function renderVar() {
  const box = $('#varPanel');
  const v = state.variation;
  if (!v || !v.moves.length) { box.hidden = true; return; }
  box.hidden = false;
  const baseFen = fenAt(v.base);
  const parts = v.moves.map((mv, k) => {
    const m = plyMeta(baseFen, k);
    const num = m.white ? `${m.no}. ` : (k === 0 ? `${m.no}... ` : '');
    return `<span class="vnum">${num}</span><span class="vmv${state.varIdx === k + 1 ? ' cur' : ''}" data-vi="${k + 1}">${esc(mv.san)}</span>`;
  }).join(' ');
  const baseLabel = v.base === 0 ? '起始局面' : (() => {
    const m = moveMeta(v.base);
    return `${m.no}${m.white ? '.' : '...'} ${state.moves[v.base - 1].san}`;
  })();
  const free = !state.moves.length;
  box.innerHTML = `<div class="var-head"><span class="muted">${free ? '著法' : `從 ${esc(baseLabel)} 之後的變化`}</span>
    <button class="btn small" id="varExit">${free ? '↺ 重新開始' : '✕ 回到對局'}</button></div>
    <div class="var-line">${parts}</div>`;
}

function moveCell(j) {
  const p = state.pos[j];
  const jd = p && p.judge;
  const cls = jd ? jd.cls : 'pending';
  const sym = jd ? CLS[jd.cls].sym : '';
  const cur = state.cur === j ? (inVar() ? ' cur-base' : ' cur') : '';
  return `<div class="mv ${cls}${cur}" data-ply="${j}">`
    + `<span>${esc(state.moves[j - 1].san)}</span><span class="sym">${sym}</span></div>`;
}

function renderMoves() {
  const n = state.moves.length;
  const box = $('#moveList');
  box.hidden = n === 0;
  let html = '';
  let j = 1;
  while (j <= n) {
    const m = moveMeta(j);
    html += `<div class="mno">${m.no}.</div>`;
    if (m.white) {
      html += moveCell(j++);
      html += j <= n ? moveCell(j++) : '<div></div>';
    } else {
      html += '<div class="mv empty">…</div>' + moveCell(j++);
    }
  }
  box.innerHTML = html;
  const el = box.querySelector('.mv.cur, .mv.cur-base');
  if (el) {
    const top = el.offsetTop, bottom = top + el.offsetHeight;
    if (top < box.scrollTop + 4 || bottom > box.scrollTop + box.clientHeight - 4) {
      box.scrollTop = top - box.clientHeight / 2;
    }
  } else if (state.cur === 0) {
    box.scrollTop = 0;
  }
}

function renderChart() {
  const n = state.moves.length;
  $('#chartCard').hidden = n === 0;
  if (!n) return;
  const W = 600, H = 120;
  const x = (i) => (i / n) * W;
  const y = (wp) => (1 - wp / 100) * H;
  let line = '';
  let lastI = -1;
  for (let i = 0; i <= n; i++) {
    const p = state.pos[i];
    if (!p) break;
    line += `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.wp).toFixed(1)} `;
    lastI = i;
  }
  let svg = `<rect width="${W}" height="${H}" fill="var(--chart-bg)"/>`;
  if (lastI >= 0) svg += `<path d="${line} L${x(lastI).toFixed(1)},${H} L0,${H} Z" fill="var(--chart-fill)"/>`;
  svg += `<line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#888" stroke-width="0.6" stroke-dasharray="4 4"/>`;
  for (let j = 1; j <= lastI; j++) {
    const jd = state.pos[j].judge;
    if (jd && CHART_DOT.includes(jd.cls)) {
      svg += `<circle cx="${x(j).toFixed(1)}" cy="${y(state.pos[j].wp).toFixed(1)}" r="3.6" fill="var(--c-${jd.cls})" stroke="#000" stroke-width="0.6"/>`;
    }
  }
  svg += `<line x1="${x(state.cur)}" y1="0" x2="${x(state.cur)}" y2="${H}" stroke="var(--accent)" stroke-width="2"/>`;
  $('#chart').innerHTML = svg;
}

/* ---------------- 持續分析 ---------------- */

function fmtNps(n) {
  if (!n) return '';
  return n >= 1e6 ? (n / 1e6).toFixed(2) + ' M' : Math.round(n / 1e3) + ' k';
}

function renderLive() {
  const L = state.live;
  const btn = $('#liveBtn');
  btn.classList.toggle('on', L.on);
  btn.textContent = L.on ? '■ 停止持續分析' : '∞ 持續分析';
  const d = L.data && L.data.fen === currentFen() ? L.data : null;
  const status = $('#liveStatus');
  const box = $('#liveLinesBox');
  if (!L.on) { status.textContent = '關閉中'; box.innerHTML = ''; return; }
  if (!d) { status.textContent = '啟動中…'; box.innerHTML = ''; return; }
  if (d.over) { status.textContent = d.over; box.innerHTML = ''; return; }
  status.textContent = `深度 ${d.depth}/${d.seldepth ?? '–'} · ${fmtNps(d.nps)}nodes/s · ${((d.time || 0)).toFixed(0)} 秒`;
  const fen = currentFen();
  box.innerHTML = d.lines.map((l) =>
    `<div class="live-line" data-uci="${l.uci}" title="點擊走這步"><span class="eval-num">${fmtScore(l.score)}</span>`
    + `<span class="live-pv">${esc(sanLine(fen, l.pv))}</span></div>`).join('');
}

function stopLiveStream() {
  const L = state.live;
  if (L.es) L.es.close();
  L.es = null;
  L.doneFen = null;
}

function ensureLive() {
  const L = state.live;
  const fen = currentFen();
  if (!L.on || !state.ready) { stopLiveStream(); return; }
  if (L.fen === fen && L.lines === prefs.lines && (L.es || L.doneFen === fen)) return;
  stopLiveStream();
  L.fen = fen;
  L.lines = prefs.lines;
  const es = new EventSource(`/api/live?fen=${encodeURIComponent(fen)}&multipv=${prefs.lines}`);
  L.es = es;
  es.onmessage = (e) => {
    if (L.es !== es) return;
    const d = JSON.parse(e.data);
    L.data = d;
    if (d.over) { es.close(); L.es = null; L.doneFen = fen; }
    renderLive();
    renderEvalBar();
    renderArrows();
    renderInfo();
  };
  es.onerror = () => {
    if (L.es !== es) return;
    es.close();
    L.es = null;
    L.doneFen = fen; // 不要自動重連
    $('#liveStatus').textContent = '連線中斷（伺服器是否還在執行？）';
  };
}

function setLive(on) {
  state.live.on = on;
  if (!on) stopLiveStream();
  render();
}

/* ---------------- 合法著法 / 走棋 ---------------- */

async function ensureLegal() {
  const fen = currentFen();
  if (state.legalFen === fen) return;
  state.legalFen = fen;
  state.legal = null;
  try {
    const r = await fetch('/api/position?fen=' + encodeURIComponent(fen));
    const d = await r.json();
    if (currentFen() !== fen) return;
    state.legal = d.legal || [];
    state.posInfo = { ...d, fen };
    renderInfo();
    if (state.selected) renderBoard();
  } catch { state.legalFen = null; }
}

function legalFrom(sq) { return state.legal ? state.legal.filter((m) => m.uci.startsWith(sq)) : []; }

function userMove(uci) {
  const m = state.legal && state.legal.find((x) => x.uci === uci);
  if (!m) return;
  state.selected = null;
  const entry = { san: m.san, uci: m.uci, fen: m.fen };
  if (!inVar() && state.cur < state.moves.length && state.moves[state.cur].uci === uci) {
    // 走的正好是對局的下一步 → 直接前進
    state.variation = null;
    state.varIdx = 0;
    state.cur++;
  } else if (state.variation && state.variation.moves[state.varIdx] && state.variation.moves[state.varIdx].uci === uci) {
    state.varIdx++;
  } else {
    if (!state.variation) state.variation = { base: state.cur, moves: [] };
    state.variation.moves = state.variation.moves.slice(0, state.varIdx);
    state.variation.moves.push(entry);
    state.varIdx = state.variation.moves.length;
    if (!state.live.on) state.live.on = true; // 走變化時自動打開引擎
  }
  playMoveSound(m.san);
  render();
}

function tryMove(from, to) {
  const cands = legalFrom(from).filter((m) => m.uci.slice(2, 4) === to);
  if (!cands.length) return false;
  if (cands.length > 1) choosePromotion(cands, to);
  else userMove(cands[0].uci);
  return true;
}

function choosePromotion(cands, to) {
  const white = currentFen().split(' ')[1] === 'w';
  const box = document.createElement('div');
  box.className = 'promo';
  const [cx] = sqCenter(to);
  const inner = document.createElement('div');
  inner.className = 'promo-col';
  inner.style.left = `${(cx - 0.5) * 12.5}%`;
  inner.style[state.flipped === white ? 'bottom' : 'top'] = '0';
  for (const pc of ['q', 'r', 'b', 'n']) {
    const m = cands.find((c) => c.uci.endsWith(pc));
    if (!m) continue;
    const b = document.createElement('button');
    b.innerHTML = pieceHtml(white ? pc.toUpperCase() : pc);
    b.addEventListener('click', (e) => { e.stopPropagation(); box.remove(); userMove(m.uci); });
    inner.appendChild(b);
  }
  box.appendChild(inner);
  box.addEventListener('click', () => { box.remove(); state.selected = null; renderBoard(); });
  $('#board').appendChild(box);
}

function sqFromPoint(x, y) {
  const r = $('#board').getBoundingClientRect();
  const vf = Math.floor(((x - r.left) / r.width) * 8);
  const vr = Math.floor(((y - r.top) / r.height) * 8);
  if (vf < 0 || vf > 7 || vr < 0 || vr > 7) return null;
  const file = state.flipped ? 7 - vf : vf;
  const row = state.flipped ? 7 - vr : vr;
  return 'abcdefgh'[file] + (8 - row);
}

let drag = null;
const boardEl = $('#board');
boardEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('.promo')) return;
  const sq = sqFromPoint(e.clientX, e.clientY);
  if (!sq) return;
  e.preventDefault();
  if (state.selected && state.selected !== sq && tryMove(state.selected, sq)) return;
  if (legalFrom(sq).length) {
    state.selected = sq;
    renderBoard();
    drag = { from: sq, x: e.clientX, y: e.clientY, ghost: null, id: e.pointerId };
    boardEl.setPointerCapture(e.pointerId);
  } else if (state.selected) {
    state.selected = null;
    renderBoard();
  }
});
boardEl.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  if (!drag.ghost) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
    const src = boardEl.querySelector(`[data-sq="${drag.from}"] .pc-img, [data-sq="${drag.from}"] .pc`);
    if (!src) return;
    const size = boardEl.getBoundingClientRect().width / 8;
    const g = document.createElement('div');
    g.className = 'drag-ghost';
    g.style.width = g.style.height = size + 'px';
    g.style.setProperty('--board', size * 8 + 'px');
    g.innerHTML = src.outerHTML;
    document.body.appendChild(g);
    src.classList.add('dragging');
    drag.ghost = g;
    drag.size = size;
  }
  drag.ghost.style.left = e.clientX - drag.size / 2 + 'px';
  drag.ghost.style.top = e.clientY - drag.size / 2 + 'px';
});
function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag;
  drag = null;
  if (!d.ghost) return; // 只是點擊：保持選取
  d.ghost.remove();
  const sq = sqFromPoint(e.clientX, e.clientY);
  if (sq && sq !== d.from && tryMove(d.from, sq)) return;
  renderBoard();
}
boardEl.addEventListener('pointerup', endDrag);
boardEl.addEventListener('pointercancel', endDrag);

/* ---------------- 音效（Web Audio 合成，不需要音檔） ---------------- */

let actx = null;
function audio() {
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state === 'suspended') actx.resume();
  return actx;
}

function knock(t, gain, freq) {
  const ctx = actx;
  const len = 0.05;
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * len), ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / data.length, 4);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = 1.4;
  const g = ctx.createGain();
  g.gain.value = gain;
  src.connect(bp).connect(g).connect(ctx.destination);
  src.start(t);
  // 低頻的「咚」，模擬木頭棋子落在棋盤上
  const o = ctx.createOscillator();
  o.type = 'sine';
  o.frequency.setValueAtTime(190, t);
  o.frequency.exponentialRampToValueAtTime(85, t + 0.08);
  const og = ctx.createGain();
  og.gain.setValueAtTime(gain * 0.6, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + 0.11);
  o.connect(og).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.13);
}

function chime(t, freq, gain) {
  const ctx = actx;
  const o = ctx.createOscillator();
  o.type = 'triangle';
  o.frequency.value = freq;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.3);
}

function playSynth(san, vol) {
  const ctx = audio();
  const t = ctx.currentTime + 0.005;
  const capture = san.includes('x');
  knock(t, (capture ? 1.0 : 0.65) * vol, capture ? 1300 : 1900);
  if (capture) knock(t + 0.06, 0.55 * vol, 1000);
  if (san.includes('#')) { chime(t + 0.05, 659, 0.15 * vol); chime(t + 0.17, 880, 0.15 * vol); }
  else if (san.includes('+')) chime(t + 0.04, 988, 0.09 * vol);
}

const soundBuffers = {}; // "set/Name" → Promise<AudioBuffer|null>
function loadSound(set, name) {
  const key = `${set}/${name}`;
  if (!soundBuffers[key]) {
    soundBuffers[key] = fetch(`sounds/${key}.mp3`)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject()))
      .then((b) => audio().decodeAudioData(b))
      .catch(() => null);
  }
  return soundBuffers[key];
}
function preloadSoundSet(set) {
  if (set === 'off' || set === 'synth') return;
  ['Move', 'Capture', ...(SOUND_SETS[set].check ? ['Check'] : [])].forEach((n) => loadSound(set, n));
}

async function playMoveSound(san) {
  const set = prefs.soundSet;
  if (set === 'off' || !prefs.volume) return;
  try {
    if (set === 'synth') { playSynth(san, prefs.volume); return; }
    const check = /[+#]/.test(san) && SOUND_SETS[set].check;
    const name = check ? 'Check' : san.includes('x') ? 'Capture' : 'Move';
    const buf = await loadSound(set, name);
    if (!buf) return;
    const ctx = audio();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = prefs.volume;
    src.connect(g).connect(ctx.destination);
    src.start();
  } catch { /* 瀏覽器不支援就算了 */ }
}
// 第一次互動時預先載入音效，避免第一步延遲
document.addEventListener('pointerdown', () => preloadSoundSet(prefs.soundSet), { once: true });

/* ---------------- 外觀設定 ---------------- */

function applyBoardTheme() {
  const t = BOARD_THEMES[prefs.board];
  boardEl.style.setProperty('--sq-light', t.light);
  boardEl.style.setProperty('--sq-dark', t.dark);
}

function savePrefs() {
  try { localStorage.setItem('chess-analyzer-prefs', JSON.stringify(prefs)); } catch { /* 忽略 */ }
}

function initAppearance() {
  const bt = $('#boardTheme');
  bt.innerHTML = Object.entries(BOARD_THEMES).map(([k, t]) => `<option value="${k}">${t.name}</option>`).join('');
  bt.value = prefs.board;
  const ps = $('#pieceSet');
  ps.innerHTML = Object.entries(PIECE_SETS).map(([k, name]) => `<option value="${k}">${name}</option>`).join('');
  ps.value = prefs.pieces;
  const snd = $('#soundSet');
  snd.innerHTML = Object.entries(SOUND_SETS).map(([k, s]) => `<option value="${k}">${s.name}</option>`).join('');
  snd.value = prefs.soundSet;
  const vol = $('#volume');
  vol.value = Math.round(prefs.volume * 100);
  const ll = $('#liveLines');
  ll.value = String(prefs.lines);
  bt.addEventListener('change', () => { prefs.board = bt.value; savePrefs(); applyBoardTheme(); });
  ps.addEventListener('change', () => { prefs.pieces = ps.value; savePrefs(); if (state.ready) renderBoard(); });
  snd.addEventListener('change', () => {
    prefs.soundSet = snd.value;
    savePrefs();
    vol.disabled = snd.value === 'off';
    preloadSoundSet(snd.value);
    playMoveSound('e4'); // 試聽
  });
  vol.disabled = prefs.soundSet === 'off';
  vol.addEventListener('input', () => { prefs.volume = vol.value / 100; savePrefs(); });
  vol.addEventListener('change', () => playMoveSound('e4'));
  ll.addEventListener('change', () => { prefs.lines = +ll.value; savePrefs(); ensureLive(); });
  applyBoardTheme();
}
initAppearance();

/* ---------------- 瀏覽 ---------------- */

function go(i, { sound = true } = {}) {
  const n = state.moves.length;
  const target = Math.max(0, Math.min(n, i));
  const wasVar = !!state.variation;
  const step = target - state.cur;
  state.variation = null;
  state.varIdx = 0;
  state.selected = null;
  state.cur = target;
  if (sound && !wasVar) {
    if (step === 1) playMoveSound(state.moves[target - 1].san);
    else if (step === -1) playMoveSound('-');
  }
  render();
}

function navPrev() {
  if (state.variation && state.varIdx > 0) {
    state.varIdx--;
    state.selected = null;
    playMoveSound('-');
    render();
  } else {
    go(state.cur - 1);
  }
}

function navNext() {
  const v = state.variation;
  if (v && state.varIdx < v.moves.length) {
    state.varIdx++;
    state.selected = null;
    playMoveSound(v.moves[state.varIdx - 1].san);
    render();
  } else if (!v) {
    go(state.cur + 1);
  }
}

document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => {
  const a = b.dataset.nav;
  if (a === 'prev') navPrev();
  else if (a === 'next') navNext();
  else go(a === 'first' ? 0 : state.moves.length, { sound: false });
}));
$('#flipBtn').addEventListener('click', () => { state.flipped = !state.flipped; renderSummary(); render(); });
$('#moveList').addEventListener('click', (e) => {
  const el = e.target.closest('[data-ply]');
  if (el) go(+el.dataset.ply, { sound: false });
});
$('#chart').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  go(Math.round(((e.clientX - r.left) / r.width) * state.moves.length), { sound: false });
});
$('#varPanel').addEventListener('click', (e) => {
  if (e.target.closest('#varExit')) {
    state.variation = null;
    state.varIdx = 0;
    render();
    return;
  }
  const el = e.target.closest('[data-vi]');
  if (el) { state.varIdx = +el.dataset.vi; state.selected = null; render(); }
});
$('#liveBtn').addEventListener('click', () => setLive(!state.live.on));
$('#liveLinesBox').addEventListener('click', (e) => {
  const el = e.target.closest('[data-uci]');
  if (el) userMove(el.dataset.uci);
});
document.addEventListener('keydown', (e) => {
  if (!state.ready || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
  if (e.key === 'ArrowLeft') navPrev();
  else if (e.key === 'ArrowRight') navNext();
  else if (e.key === 'Home') go(0, { sound: false });
  else if (e.key === 'End') go(state.moves.length, { sound: false });
  else if (e.key === 'f' || e.key === 'F') $('#flipBtn').click();
  else if (e.key === 'l' || e.key === 'L') setLive(!state.live.on);
  else if (e.key === 'Escape') { if (state.variation) { state.variation = null; state.varIdx = 0; render(); } }
  else return;
  e.preventDefault();
});

/* ---------------- PGN 輸入 ---------------- */

function showError(msg) {
  const el = $('#error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

let gamesTimer = null;
function scheduleGamesRefresh() {
  clearTimeout(gamesTimer);
  gamesTimer = setTimeout(refreshGames, 400);
}

async function refreshGames() {
  const sel = $('#gameSelect');
  const pgn = $('#pgn').value.trim();
  if (!pgn) { sel.hidden = true; sel.innerHTML = ''; return; }
  try {
    const res = await fetch('/api/games', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pgn }),
    });
    const { games } = await res.json();
    const prevSel = sel.value;
    sel.innerHTML = games.map((g, i) =>
      `<option value="${i}">${i + 1}. ${esc(g.white)} vs ${esc(g.black)}  ${esc(g.result)}  ${esc(g.date)}  (${g.plies} 步)${g.cached ? '  ✓已分析' : ''}</option>`).join('');
    if (prevSel && +prevSel < games.length) sel.value = prevSel;
    sel.hidden = games.length <= 1;
    state.games = games;
    autoLoadCached();
  } catch { /* 忽略 */ }
}

/** 選到的棋譜如果分析過，就直接載入先前的結果 */
function autoLoadCached() {
  const g = state.games && state.games[+($('#gameSelect').value || 0)];
  if (!g || !g.cached || g.key === state.shownKey || state.controller) return;
  $('#depth').value = g.cached.depth;
  analyze();
}
$('#gameSelect').addEventListener('change', autoLoadCached);

/* ---------------- 分析紀錄 ---------------- */

function fmtSaved(s) {
  return s ? s.replace('T', ' ').slice(0, 16) : '';
}

async function refreshHistory() {
  try {
    const { items } = await (await fetch('/api/history')).json();
    $('#historyCount').textContent = items.length ? `（${items.length}）` : '';
    $('#historyList').innerHTML = items.length ? items.map((it) => `
      <div class="hist-row" data-key="${it.key}">
        <div class="hist-main">
          <b>${esc(it.white)} vs ${esc(it.black)}</b> <span class="muted">${esc(it.result)}</span>
          <div class="muted hist-sub">${[it.opening, it.date && !it.date.startsWith('?') ? it.date : '', `${it.plies} 步`, `深度 ${it.depth}`]
            .filter(Boolean).map(esc).join(' · ')}</div>
        </div>
        <span class="muted hist-saved">${esc(fmtSaved(it.saved))}</span>
        <button class="btn small hist-del" title="刪除這筆紀錄">✕</button>
      </div>`).join('') : '<div class="muted">還沒有分析紀錄。分析完整盤棋後會自動儲存。</div>';
  } catch { /* 忽略 */ }
}

$('#historyList').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-key]');
  if (!row) return;
  const key = row.dataset.key;
  if (e.target.closest('.hist-del')) {
    if (!confirm('確定要刪除這筆分析紀錄嗎？（無法復原）')) return;
    await fetch(`/api/history/${key}`, { method: 'DELETE' });
    refreshHistory();
    return;
  }
  const d = await (await fetch(`/api/history/${key}`)).json();
  if (!d.pgn) return;
  $('#pgn').value = d.pgn;
  $('#depth').value = d.depth;
  $('#gameSelect').hidden = true;
  $('#gameSelect').innerHTML = '';
  state.games = null;
  analyze();
  $('#historyBox').open = false;
});
refreshHistory();

function loadFile(file) {
  const reader = new FileReader();
  reader.onload = () => { $('#pgn').value = reader.result; refreshGames(); };
  reader.readAsText(file);
}

$('#pgn').addEventListener('input', scheduleGamesRefresh);
$('#file').addEventListener('change', (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; });
const ta = $('#pgn');
ta.addEventListener('dragover', (e) => { e.preventDefault(); ta.classList.add('dragover'); });
ta.addEventListener('dragleave', () => ta.classList.remove('dragover'));
ta.addEventListener('drop', (e) => {
  e.preventDefault(); ta.classList.remove('dragover');
  if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
});

/* ---------------- 整盤分析 ---------------- */

function setBusy(busy) {
  $('#analyzeBtn').disabled = busy;
  $('#stopBtn').hidden = !busy;
}

function updateProgress() {
  $('#progress').hidden = false;
  const total = state.moves.length + 1;
  const got = state.pos.filter(Boolean).length;
  $('#progressBar').style.width = (got / total) * 100 + '%';
  const c = state.cachedInfo;
  $('#progressText').textContent = !state.done
    ? `分析中 ${got} / ${total}`
    : c ? `已載入先前的分析（深度 ${c.depth}，${fmtSaved(c.saved)} 儲存）`
      : `分析完成並已儲存（${state.moves.length} 步，深度 ${$('#depth').value}）`;
}

function resetBoardState() {
  state.pos = [];
  state.cur = 0;
  state.done = false;
  state.variation = null;
  state.varIdx = 0;
  state.selected = null;
  state.legalFen = null;
  state.ready = true;
  $('#analysis').hidden = false;
}

function handleMsg(msg) {
  if (msg.type === 'meta') {
    state.shownKey = msg.key;
    state.cachedInfo = msg.cached;
    $('#reanalyzeBtn').hidden = !msg.cached;
    state.startFen = msg.startFen;
    state.moves = msg.moves;
    state.headers = msg.headers || {};
    resetBoardState();
    if (msg.errors && msg.errors.length) showError('棋譜有部分無法解析，只分析到能讀的地方：\n' + msg.errors.join('\n'));
    renderSummary();
    render();
    updateProgress();
    if (state.pendingGo) { // 從弱點報告點進來：直接跳到那一步
      const ply = state.pendingGo;
      state.pendingGo = null;
      go(ply, { sound: false });
    }
  } else if (msg.type === 'pos') {
    state.pos[msg.i] = msg;
    renderSummary();
    if (msg.i === state.cur && !inVar()) { renderInfo(); renderArrows(); renderEvalBar(); renderBoard(); }
    renderMoves();
    renderChart();
    updateProgress();
  } else if (msg.type === 'done') {
    state.done = true;
    updateProgress();
    renderInfo();
    if (msg.saved) {
      refreshHistory();
      if (state.games) state.games.forEach((g) => { if (g.key === state.shownKey) g.cached = { depth: +$('#depth').value }; });
    }
  } else if (msg.type === 'error') {
    showError(msg.error);
  }
}

async function analyze({ force = false } = {}) {
  const pgn = $('#pgn').value.trim();
  if (!pgn) { showError('請先貼上或開啟 PGN 棋譜。'); return; }
  showError('');
  if (state.controller) state.controller.abort();
  const ctrl = new AbortController();
  state.controller = ctrl;
  setBusy(true);
  try {
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pgn, game: +($('#gameSelect').value || 0), depth: +$('#depth').value || 18, force }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e.error || `伺服器錯誤 (HTTP ${res.status})`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, k);
        buf = buf.slice(k + 1);
        if (line.trim()) handleMsg(JSON.parse(line));
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') showError(e.message || String(e));
    else $('#progressText').textContent = '已停止';
  } finally {
    if (state.controller === ctrl) { state.controller = null; setBusy(false); }
  }
}

function startFreeBoard() {
  if (state.controller) state.controller.abort();
  showError('');
  $('#progress').hidden = true;
  state.startFen = START_FEN;
  state.moves = [];
  state.headers = {};
  state.shownKey = null;
  state.cachedInfo = null;
  $('#reanalyzeBtn').hidden = true;
  resetBoardState();
  state.done = true;
  state.live.on = true;
  renderSummary();
  render();
}

$('#analyzeBtn').addEventListener('click', () => analyze());
$('#reanalyzeBtn').addEventListener('click', () => analyze({ force: true }));
$('#stopBtn').addEventListener('click', () => { if (state.controller) state.controller.abort(); });
$('#freeBtn').addEventListener('click', startFreeBoard);

fetch('/api/info').then((r) => r.json()).then((d) => {
  $('#engineInfo').textContent = `${d.engine} · ${d.threads} 執行緒 · Hash ${d.hash} MB`;
}).catch(() => { $('#engineInfo').textContent = '無法連線到引擎，請確認 server.py 有在執行'; });
