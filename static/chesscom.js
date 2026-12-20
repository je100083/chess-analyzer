'use strict';
/* Chess.com 抓棋譜、背景批次分析、弱點報告。
   和 app.js 共用全域的 $、esc、state、analyze()、go()。 */

const cc = { games: [], user: '', polling: null, lastDone: -1, running: false, report: null, open: new Set(), checks: new Map(), checking: false };
const TC_LABEL = { bullet: '子彈棋', blitz: '閃電棋', rapid: '快棋', daily: '每日棋', unknown: '其他', all: '全部' };
const RESULT_LABEL = { win: '勝', draw: '和', loss: '負', unknown: '?' };
const PHASE_LABEL = { opening: '開局', middlegame: '中局', endgame: '殘局' };

/* ---------------- 分頁 ---------------- */

function setTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('#tabPgn').hidden = name !== 'pgn';
  $('#tabCc').hidden = name !== 'cc';
  $('#tabCompare').hidden = name !== 'compare';
  document.body.dataset.tab = name; // 對比分頁只顯示對比結果，其他分頁只顯示弱點報告
  try { localStorage.setItem('chess-analyzer-tab', name); } catch { /* 忽略 */ }
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setTab(t.dataset.tab)));

/* ---------------- 設定記憶 ---------------- */

const ccDepths = { opening: 14, full: 12 }; // 兩種範圍各記各的深度
$('#ccScope').addEventListener('change', () => { $('#ccDepth').value = ccDepths[$('#ccScope').value]; });
$('#ccDepth').addEventListener('change', () => { ccDepths[$('#ccScope').value] = +$('#ccDepth').value || 12; });

// 盤數可自行輸入，限制在 1–500；沒填或看不懂就用 20
const CC_MAX_GAMES = 500;
function gameCount(input, fallback) {
  const n = Math.round(+input.value);
  return n ? Math.max(1, Math.min(CC_MAX_GAMES, n)) : fallback;
}
const ccCount = () => gameCount($('#ccCount'), 20);
$('#ccCount').addEventListener('change', () => { $('#ccCount').value = ccCount(); });

function loadCcPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('chess-analyzer-cc') || '{}');
    if (p.user) $('#ccUser').value = p.user;
    if (p.tc) $('#ccTc').value = p.tc;
    if (p.count) { $('#ccCount').value = p.count; $('#ccCount').value = ccCount(); }
    if (p.scope) $('#ccScope').value = p.scope;
    if (p.depths) Object.assign(ccDepths, p.depths);
    else if (p.depth) ccDepths.full = +p.depth; // 舊版設定只有整盤分析的深度
    $('#ccDepth').value = ccDepths[$('#ccScope').value];
    const tab = localStorage.getItem('chess-analyzer-tab');
    if (tab) setTab(tab);
  } catch { /* 忽略 */ }
}
function saveCcPrefs() {
  try {
    localStorage.setItem('chess-analyzer-cc', JSON.stringify({
      user: $('#ccUser').value.trim(), tc: $('#ccTc').value, count: ccCount(),
      scope: $('#ccScope').value, depths: ccDepths,
    }));
  } catch { /* 忽略 */ }
}

/* ---------------- 抓棋譜 + 批次分析 ---------------- */

function ccError(msg) {
  $('#ccError').textContent = msg || '';
  $('#ccError').hidden = !msg;
}
function ccProgress(frac, text) {
  $('#ccProgress').hidden = frac === null;
  if (frac === null) return;
  $('#ccProgressBar').style.width = Math.round(frac * 100) + '%';
  $('#ccProgressText').textContent = text;
}
function setCcBusy(busy) {
  $('#ccFetchBtn').disabled = busy;
  $('#ccStopBtn').hidden = !busy;
}

function ccParams() {
  return { user: $('#ccUser').value.trim(), tc: $('#ccTc').value, count: ccCount(), depth: +$('#ccDepth').value || 12, scope: $('#ccScope').value };
}

async function ccFetch() {
  const p = ccParams();
  if (!p.user) { ccError('請輸入 Chess.com 帳號'); return; }
  saveCcPrefs();
  ccError('');
  setCcBusy(true);
  ccProgress(0, '正在從 Chess.com 抓棋譜…');
  try {
    const r = await fetch(`/api/chesscom/games?user=${encodeURIComponent(p.user)}&count=${p.count}&tc=${p.tc}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '抓取失敗');
    cc.user = d.user;
    cc.games = d.games;
    renderCcList(0);
    if (!d.games.length) throw new Error(`找不到 ${d.user} 符合條件的對局`);
    const r2 = await fetch('/api/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: d.user, depth: p.depth, scope: p.scope, pgns: d.games.map((g) => g.pgn) }),
    });
    const b = await r2.json();
    if (!r2.ok) throw new Error(b.error || '無法開始分析');
    startPolling();
  } catch (e) {
    ccError(e.message);
    setCcBusy(false);
    ccProgress(null);
  }
}

function startPolling() {
  clearInterval(cc.polling);
  cc.lastDone = -1;
  cc.polling = setInterval(pollBatch, 1000);
  pollBatch();
}

async function pollBatch() {
  let b;
  try { b = await (await fetch('/api/batch')).json(); } catch { return; }
  const partial = b.current && b.plies ? b.ply / (b.plies + 1) : 0;
  const frac = b.total ? Math.min(1, (b.done + partial) / b.total) : 1;
  cc.running = b.running;
  if (b.running) {
    setCcBusy(true);
    ccProgress(frac, `分析中：第 ${Math.min(b.done + 1, b.total)} / ${b.total} 盤`
      + (b.current ? `（${b.current}，${b.ply} / ${b.plies} 步）` : '')
      + (b.analyzed || b.done ? ` · 已完成 ${b.done} 盤` : ''));
  } else {
    ccProgress(1, b.stop
      ? `已停止：完成 ${b.done} / ${b.total} 盤`
      : `完成 ${b.total} 盤（新分析 ${b.analyzed} 盤，其餘先前已分析過）`);
  }
  if (b.done !== cc.lastDone) {
    cc.lastDone = b.done;
    renderCcList(b.done);
    if (b.done > 0) loadReport({ quiet: true }); // 邊分析邊更新報告
  }
  if (!b.running) {
    clearInterval(cc.polling);
    cc.polling = null;
    setCcBusy(false);
    if (b.errors && b.errors.length) ccError('部分對局分析失敗：\n' + b.errors.join('\n'));
    loadReport({ quiet: true });
    if (typeof refreshHistory === 'function') refreshHistory();
  }
}

function renderCcList(doneCount) {
  const box = $('#ccListBox');
  box.hidden = !cc.games.length;
  $('#ccListCount').textContent = cc.games.length ? `（${cc.games.length}）` : '';
  $('#ccList').innerHTML = cc.games.map((g, i) => {
    const done = g.cached || ($('#ccScope').value === 'opening' && g.cachedOpening) || i < doneCount;
    const date = g.end ? new Date(g.end * 1000).toLocaleDateString('zh-TW') : '';
    return `<div class="cc-row-game${done ? '' : ' pending'}" data-key="${g.key}" data-idx="${i}">
      <span class="res ${g.result}">${RESULT_LABEL[g.result]}</span>
      <span class="cc-color">${g.color === 'white' ? '○' : '●'}</span>
      <span class="cc-opp">vs ${esc(g.opponent)} <span class="muted">(${g.oppRating ?? '?'})</span></span>
      <span class="muted cc-open">${esc(g.opening)}</span>
      <span class="muted">${TC_LABEL[g.timeClass] || g.timeClass} · ${date}</span>
      <span class="cc-status">${done ? '✓' : '…'}</span>
    </div>`;
  }).join('');
}

$('#ccList').addEventListener('click', (e) => {
  const row = e.target.closest('[data-idx]');
  if (!row) return;
  const g = cc.games[+row.dataset.idx];
  openPgnAt(g.pgn, 0, g.cached);
});

$('#ccFetchBtn').addEventListener('click', ccFetch);
$('#ccStopBtn').addEventListener('click', () => fetch('/api/batch/stop', { method: 'POST' }));
$('#ccReportBtn').addEventListener('click', () => { saveCcPrefs(); loadReport(); });
$('#ccUser').addEventListener('keydown', (e) => { if (e.key === 'Enter') ccFetch(); });

/* ---------------- 打開某盤棋的某一步 ---------------- */

function openPgnAt(pgn, ply, depth) {
  $('#pgn').value = pgn;
  $('#gameSelect').hidden = true;
  $('#gameSelect').innerHTML = '';
  state.games = null;
  if (depth) $('#depth').value = depth;
  state.pendingGo = ply;
  analyze();
  setTimeout(() => $('#analysis').scrollIntoView({ behavior: 'smooth', block: 'start' }), 300);
}

async function openRecordAt(key, ply) {
  const d = await (await fetch(`/api/history/${key}`)).json();
  if (d.pgn) openPgnAt(d.pgn, ply, d.depth);
}

/* ---------------- 弱點報告 ---------------- */

async function loadReport({ quiet = false } = {}) {
  const p = ccParams();
  if (!p.user) { if (!quiet) ccError('請輸入 Chess.com 帳號'); return; }
  try {
    const r = await fetch(`/api/report?user=${encodeURIComponent(p.user)}&tc=${p.tc}&limit=${p.count}`);
    const rep = await r.json();
    if (!r.ok) throw new Error(rep.error || '無法產生報告');
    if (!rep.opening || rep.radar.axes[0].elo === undefined) throw new Error('伺服器還是舊版，請關掉 start.bat 的視窗後重新啟動。');
    cc.report = rep;
    cc.reportParams = p;
    renderReport(rep, p);
    if (!cc.running) verifyRecurring();
  } catch (e) {
    if (!quiet) ccError(e.message);
  }
}

const pct = (v) => (v === null || v === undefined ? '–' : `${v}%`);
const bar = (v, cls = '') => `<span class="hbar ${cls}"><span style="width:${Math.max(0, Math.min(100, v || 0))}%"></span></span>`;

function renderReport(rep, p) {
  const panel = $('#reportPanel');
  panel.hidden = false;
  const op = rep.opening;
  const tcText = p.tc !== 'all' ? `（${TC_LABEL[p.tc]}）` : '';
  if (!op.games) {
    panel.innerHTML = `<div class="card"><div class="rep-head"><h2>${esc(rep.user)} 的開局報告</h2></div>
      <div class="muted">還沒有 ${esc(rep.user)}${tcText} 分析過的對局，先按「抓棋譜並分析」。</div></div>`;
    return;
  }
  panel.innerHTML = radarHtml(rep.radar) + openingHtml(rep, tcText) + fullStatsHtml(rep);
}

/* ---------------- 開局報告 ---------------- */

const SIDE = { white: '○ 執白', black: '● 執黑' };
const VERDICT = {
  weak: ['不擅長', '走完開局時就已經落後'],
  later: ['輸在後面', '開局沒問題，但最後得分率偏低'],
  ok: ['正常', ''],
  good: ['擅長', '走完開局時通常占優'],
  few: ['盤數太少', '少於 3 盤，先不下結論'],
};
const FINE_LOSS = 3; // 深度複查後損失低於這個值，就不當成失誤

function miniBoard(fen, color, arrows) {
  const flipped = color === 'black';
  const b = parseBoard(fen);
  let html = '';
  for (let vr = 0; vr < 8; vr++) {
    for (let vf = 0; vf < 8; vf++) {
      const row = flipped ? 7 - vr : vr;
      const file = flipped ? 7 - vf : vf;
      html += `<div class="sq ${(row + file) % 2 === 0 ? 'light' : 'dark'}">${b[row][file] ? pieceHtml(b[row][file]) : ''}</div>`;
    }
  }
  const svg = arrows.map(([uci, c]) => arrowSvg(uci, c, 0.85, flipped)).join('');
  const t = BOARD_THEMES[prefs.board] || Object.values(BOARD_THEMES)[0];
  return `<div class="mini" style="--sq-light:${t.light};--sq-dark:${t.dark}">${html}<svg viewBox="0 0 8 8">${svg}</svg></div>`;
}

/** 把 SAN 變化加上回合數：moveNo 是第一步的回合，white 表示第一步是不是白方 */
function numberedLine(sans, moveNo, white) {
  return sans.map((san, k) => {
    const w = white ? k % 2 === 0 : k % 2 === 1;
    const n = moveNo + Math.floor((k + (white ? 0 : 1)) / 2);
    return w ? `${n}. ${san}` : k === 0 ? `${n}... ${san}` : san;
  }).join(' ');
}

const recKey = (r) => r.fen + r.bad.map((b) => b.uci).join();

/** 複查過的數字優先；回傳顯示用的資料 */
function recView(r) {
  const c = cc.checks.get(recKey(r));
  const bad = r.bad.map((b) => ({ ...b, loss: c ? c.moves[b.uci].loss : b.loss, line: c ? c.moves[b.uci].line : [] }));
  return {
    checked: !!c, bad, best: c ? c.line[0] : r.best, bestUci: c ? c.bestUci : r.bestUci, line: c ? c.line : [],
    fine: !!c && bad.every((b) => b.loss < FINE_LOSS),
  };
}

function recurringHtml(r) {
  const v = recView(r);
  const white = r.color === 'white';
  const num = (san) => `${r.moveNo}${white ? '.' : '...'} ${esc(san)}`;
  const arrows = v.bad.filter((b) => !v.checked || b.loss >= FINE_LOSS).map((b) => [b.uci, '#d93a32']);
  if (v.bestUci) arrows.push([v.bestUci, '#3f9b46']);
  const badRows = v.bad.map((b) => `<li><b>${num(b.san)}</b> 走了 ${b.count} 次，平均損失 ${b.loss}% 勝率${
    v.checked && b.loss < FINE_LOSS ? '（複查後沒問題）' : ''}${
    b.line.length && b.loss >= FINE_LOSS ? `<div class="muted">對方可以回 ${esc(numberedLine(b.line, r.moveNo + (white ? 0 : 1), !white))}</div>` : ''}</li>`).join('');
  return `<div class="rec">
    ${miniBoard(r.fen, r.color, arrows)}
    <div class="rec-body">
      <div class="rec-t">${SIDE[r.color]} · ${esc(r.opening || '未知開局')}</div>
      <div class="muted">走到這個局面 ${r.reached} 次，走錯 ${r.wrong} 次${r.lastWasRight ? '；最近一次走對了' : ''}</div>
      <ul>${badRows}</ul>
      <div class="rec-best">應走 <b>${v.best ? num(v.best) : '–'}</b>${
        v.line.length > 1 ? `<div class="muted">${esc(numberedLine(v.line, r.moveNo, white))}</div>` : ''}</div>
      <div class="rec-foot">${r.games.map((g) => `<button class="link" data-key="${g.key}" data-ply="${g.ply}" title="打開這盤棋並跳到這一步">${esc(g.date)} vs ${esc(g.opponent)}</button>`).join('')}</div>
      <div class="muted rec-check">${v.checked ? '已用深度 18 複查' : '尚未複查，數字可能有誤差'}</div>
    </div></div>`;
}

function exampleLink(x) {
  return `<button class="link" data-key="${x.key}" data-ply="${x.ply}" title="vs ${esc(x.opponent)}，損失 ${x.loss}%">${
    x.moveNo}${x.color === 'white' ? '.' : '...'} ${esc(x.san)}${x.best ? `（應走 ${esc(x.best)}）` : ''}</button>`;
}

function openingHtml(rep, tcText) {
  const op = rep.opening;
  const o = op.overall;
  const exitTile = (c) => {
    const v = op.byColor[c];
    return [`${c === 'white' ? '執白' : '執黑'}走完開局時勝率`, pct(v.exitWp), v.games ? `${v.games} 盤 · 正常約 ${op.par[c]}%` : '沒有對局'];
  };
  const tiles = [
    exitTile('white'), exitTile('black'),
    ['每盤開局失誤', o.errorsPerGame, '勝率損失 5% 以上的著法'],
    ['開局準確度', pct(o.acc), `前 ${op.moves} 回合`],
  ].map(([k, v, sub]) => `<div class="tile"><div class="tile-k">${k}</div><div class="tile-v">${v}</div><div class="tile-sub muted">${sub}</div></div>`).join('');

  const insights = op.insights.length ? op.insights.map((x, i) => insightHtml(x, i)).join('')
    : `<div class="muted">目前看不出明顯的開局弱點${op.games < 20 ? `（只有 ${op.games} 盤，建議至少 20 盤）` : ''}。</div>`;

  const real = op.recurring.filter((r) => !recView(r).fine);
  const fine = op.recurring.length - real.length;
  const rec = (real.length ? `<div class="recs">${real.map(recurringHtml).join('')}</div>`
    : `<div class="muted">這 ${op.games} 盤裡，沒有在完全相同的局面走錯兩次以上。${op.games < 100 ? '盤數抓多一點，比較容易看出來。' : ''}</div>`)
    + (fine ? `<div class="muted rep-foot">另有 ${fine} 個局面經深度複查後其實沒問題，已略過。</div>` : '');

  const habits = op.habits.length ? `<h3 class="rep-sub">同一步棋，不同局面多次出錯</h3>
    <table class="rep-table">${op.habits.map((h) => `<tr>
      <td><b>${esc(h.san)}</b> <span class="muted">${SIDE[h.color]} · ${esc(h.opening)}</span>
        <div class="muted">${h.played} 盤走過這步，其中 ${h.games} 盤是失誤，平均損失 ${h.loss}% 勝率</div>
        <div>${h.examples.map(exampleLink).join('')}</div></td></tr>`).join('')}</table>` : '';

  const table = ['white', 'black'].map((c) => {
    const rows = op.openings.filter((r) => r.color === c);
    if (!rows.length) return '';
    return `<tr class="op-side"><th>${SIDE[c]}</th><th>盤數</th><th>得分率</th><th>走完開局時勝率</th><th>每盤失誤</th><th></th></tr>`
      + rows.map((r) => {
        const id = `op:${c}:${r.name}`;
        const open = cc.open.has(id);
        const [label, tip] = VERDICT[r.verdict];
        const detail = !open ? '' : `<tr class="op-detail"><td colspan="6">
          ${r.variations.map((v) => `<div class="op-var"><span>${esc(v.name)}</span><span>${v.games} 盤</span><span>得分率 ${pct(v.score)}</span><span>勝率 ${pct(v.exitWp)}</span></div>`).join('')}
          <div class="op-games">${r.gameList.map((g) => `<button class="link" data-key="${g.key}" data-ply="${g.ply}">
            <span class="res ${g.result}">${RESULT_LABEL[g.result]}</span> ${esc(g.date)} vs ${esc(g.opponent)}
            <span class="muted">${g.san ? `第一個失誤 ${Math.ceil(g.ply / 2)}${g.ply % 2 ? '.' : '...'} ${esc(g.san)}` : '開局沒有失誤'}</span></button>`).join('')}</div></td></tr>`;
        return `<tr class="op-row" data-open="${esc(id)}" tabindex="0" role="button" aria-expanded="${open}">
          <td><span class="tri">${open ? '▾' : '▸'}</span> ${esc(r.name)}</td><td>${r.games}</td><td>${pct(r.score)}</td>
          <td>${pct(r.exitWp)}</td><td>${r.errorsPerGame}</td>
          <td class="nowrap"><span class="verdict ${r.verdict}" title="${tip}">${label}</span></td></tr>${detail}`;
      }).join('');
  }).join('');

  const motifs = op.motifs.length ? `<table class="rep-table">${op.motifs.map((m) => `<tr>
      <td><b>${esc(m.name)}</b><div class="muted">${esc(m.advice)}</div>
        <div>${m.examples.map(exampleLink).join('')}</div></td>
      <td class="nowrap">${bar(m.share, 'bad')}${m.count} 次</td></tr>`).join('')}</table>`
    : '<div class="muted">開局沒有明顯失誤。</div>';

  return `<div class="card">
      <div class="rep-head">
        <h2>${esc(rep.user)} 的開局報告</h2>
        <span class="muted">最近 ${op.games} 盤${tcText} · 前 ${op.moves} 回合</span>
        <span class="spacer"></span>
        <button class="btn small" id="repClose">收起</button>
      </div>
      <div class="tiles">${tiles}</div>
      <h3 class="rep-sub">重點</h3>
      <div class="insights">${insights}</div>
    </div>
    <div class="card rep-card"><h3>常犯的開局失誤 <span class="muted rep-hint">同一個局面走錯兩次以上；紅色是你走的，綠色是該走的</span></h3>${rec}${habits}</div>
    <div class="card rep-card"><h3>各開局的表現 <span class="muted rep-hint">點開看變化和對局</span></h3>
      <div class="scroll-x"><table class="rep-table op-table">${table}</table></div></div>
    <div class="card rep-card"><h3>開局失誤型態</h3>${motifs}</div>`;
}

/** 逐一用較深的深度複查重複走錯的局面（批次分析中不做，避免搶引擎） */
async function verifyRecurring() {
  if (cc.checking) return;
  cc.checking = true;
  try {
    for (;;) {
      const r = !cc.running && cc.report && cc.report.opening.games
        && cc.report.opening.recurring.find((x) => !cc.checks.has(recKey(x)));
      if (!r) break;
      const res = await fetch('/api/opening/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fen: r.fen, moves: r.bad.map((b) => b.uci) }),
      });
      if (!res.ok) break;
      cc.checks.set(recKey(r), await res.json());
      if (!$('#reportPanel').hidden) renderReport(cc.report, cc.reportParams);
    }
  } catch { /* 伺服器關閉：保留未複查的數字 */ }
  cc.checking = false;
}

function insightHtml(x, i) {
  return `<div class="insight">
      <div class="insight-n">${i + 1}</div>
      <div><div class="insight-t">${esc(x.title)}</div>
        <div class="insight-d">${esc(x.detail)}</div>
        <div class="insight-a"><b>建議：</b>${esc(x.advice)}</div></div></div>`;
}

/* ---------------- 整盤統計 ---------------- */

function fullStatsHtml(rep) {
  if (!rep.games) return '';
  const o = rep.overall;
  const conv = rep.conversion;
  const convRate = conv.winningGames ? Math.round(100 * conv.converted / conv.winningGames) : null;

  const tiles = [
    ['平均準確度', pct(o.acc), ''],
    ['得分率', pct(o.score), `${o.wins} 勝 ${o.draws} 和 ${o.losses} 負`],
    ['每盤大錯', o.blunderPerGame, `失誤 ${o.mistakePerGame} · 不精確 ${o.inaccuracyPerGame}`],
    ['每盤錯失', o.missPerGame, '對手犯錯卻沒抓住'],
    ['優勢局轉換', convRate === null ? '–' : convRate + '%', conv.winningGames ? `${conv.winningGames} 盤大優中贏 ${conv.converted} 盤` : '沒有大優的對局'],
  ].map(([k, v, sub]) => `<div class="tile"><div class="tile-k">${k}</div><div class="tile-v">${v}</div><div class="tile-sub muted">${sub}</div></div>`).join('');

  const insights = rep.insights.length
    ? rep.insights.map(insightHtml).join('')
    : `<div class="muted">目前沒有特別突出的弱點${rep.games < 10 ? `（只有 ${rep.games} 盤，樣本可能太少）` : ''}。</div>`;

  const phaseRows = ['opening', 'middlegame', 'endgame'].map((k) => [k, rep.byPhase[k]]).map(([k, v]) => `<tr>
      <td>${PHASE_LABEL[k]}</td><td>${bar(v.acc)} ${pct(v.acc)}</td><td>${pct(v.errorRate)}</td><td class="muted">${v.moves}</td></tr>`).join('');

  const colorRows = ['white', 'black'].map((c) => {
    const v = rep.byColor[c];
    return `<tr><td>${c === 'white' ? '○ 執白' : '● 執黑'}</td><td>${v.games}</td>
      <td>${v.games ? `${v.wins}/${v.draws}/${v.losses}` : '–'}</td><td>${pct(v.score)}</td><td>${pct(v.acc)}</td></tr>`;
  }).join('');

  const tp = rep.timePressure;
  const tpBlock = tp.low.moves + tp.normal.moves ? `
    <div class="card rep-card"><h3>時間壓力</h3>
      <table class="rep-table"><tr><th></th><th>準確度</th><th>失誤率</th><th>步數</th></tr>
        <tr><td>時間充裕</td><td>${pct(tp.normal.acc)}</td><td>${pct(tp.normal.errorRate)}</td><td class="muted">${tp.normal.moves}</td></tr>
        <tr><td>時間緊迫</td><td>${pct(tp.low.acc)}</td><td>${pct(tp.low.errorRate)}</td><td class="muted">${tp.low.moves}</td></tr>
      </table><div class="muted rep-foot">時間緊迫 = 剩不到 30 秒或 10% 的時間（每日棋不計）</div></div>` : '';

  const typeRows = rep.errorTypes.length ? rep.errorTypes.map((t) => `<tr>
      <td>${esc(t.name)}</td><td class="nowrap">${bar(t.share, 'bad')}${t.count} <span class="muted">(${t.share}%)</span></td></tr>`).join('')
    : '<tr><td class="muted">沒有失誤</td></tr>';

  const tcEntries = Object.entries(rep.byTimeClass);
  const tcBlock = tcEntries.length > 1 ? `
    <div class="card rep-card"><h3>各時間制</h3>
      <table class="rep-table"><tr><th></th><th>盤數</th><th>得分率</th><th>準確度</th></tr>
      ${tcEntries.map(([k, v]) => `<tr><td>${TC_LABEL[k] || k}</td><td>${v.games}</td><td>${pct(v.score)}</td><td>${pct(v.acc)}</td></tr>`).join('')}
      </table></div>` : '';

  const worstRows = rep.worst.map((w) => `<div class="worst-row" data-key="${w.key}" data-ply="${w.ply}" title="打開這盤棋並跳到這一步">
      <span class="badge ${w.cls}">${CLS[w.cls].sym} ${CLS[w.cls].label}</span>
      <span class="worst-move"><b>${esc(w.san)}</b>${w.better ? ` <span class="muted">→ 應走</span> <b>${esc(w.better)}</b>` : ''}</span>
      <span class="muted">${esc(w.type)} · ${esc(w.phase)}</span>
      <span class="muted worst-meta">vs ${esc(w.opponent)} · ${esc(w.date)} · 勝率 −${w.loss}%</span>
    </div>`).join('') || '<div class="muted">沒有失誤或大錯。</div>';

  const recentRows = rep.recentGames.map((g) => `<div class="recent-row" data-key="${g.key}" data-ply="0">
      <span class="res ${g.result}">${RESULT_LABEL[g.result]}</span>
      <span>${g.color === 'white' ? '○' : '●'} vs ${esc(g.opponent)}</span>
      <span class="muted recent-open">${esc(g.opening)}</span>
      <span class="muted">${TC_LABEL[g.timeClass] || ''} · ${esc(g.date)}</span>
      <span class="recent-acc">${pct(g.acc)}</span></div>`).join('');

  return `<details class="card" data-keep="full"${cc.open.has('full') ? ' open' : ''}>
      <summary><b>整盤統計</b> <span class="muted">中局、殘局、時間壓力、最嚴重的失誤（${rep.games} 盤整盤分析過，你走的 ${o.moves} 步）</span></summary>
      <div class="full-body">
      <div class="tiles">${tiles}</div>
      <h3 class="rep-sub">主要弱點</h3>
      <div class="insights">${insights}</div>
    <div class="rep-grid">
      <div class="card rep-card"><h3>各階段表現</h3>
        <table class="rep-table"><tr><th></th><th>準確度</th><th>失誤率</th><th>步數</th></tr>${phaseRows}</table>
        <div class="muted rep-foot">失誤率 = 失誤＋大錯＋錯失 佔你所有著法的比例</div></div>
      <div class="card rep-card"><h3>失誤類型</h3><table class="rep-table">${typeRows}</table></div>
      ${tpBlock}
      <div class="card rep-card"><h3>執白 vs 執黑</h3>
        <table class="rep-table"><tr><th></th><th>盤數</th><th>勝/和/負</th><th>得分率</th><th>準確度</th></tr>${colorRows}</table></div>
      ${tcBlock}
    </div>
    <div class="card rep-card"><h3>最嚴重的失誤 <span class="muted rep-hint">點一下打開那盤棋，直接跳到那一步</span></h3>${worstRows}</div>
    <div class="card rep-card"><details><summary><b>這份報告包含的對局</b> <span class="muted">（${rep.recentGames.length}）</span></summary>
      <div class="recent">${recentRows}</div></details></div>
    </div></details>`;
}

$('#reportPanel').addEventListener('click', (e) => {
  if (e.target.closest('#repClose')) { $('#reportPanel').hidden = true; return; }
  const row = e.target.closest('[data-key][data-ply]');
  if (row) { openRecordAt(row.dataset.key, +row.dataset.ply); return; }
  toggleOpening(e.target.closest('[data-open]'));
});
$('#reportPanel').addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-open]')) { e.preventDefault(); toggleOpening(e.target); }
});
function toggleOpening(el) {
  if (!el) return;
  const id = el.dataset.open;
  if (!cc.open.delete(id)) cc.open.add(id);
  renderReport(cc.report, cc.reportParams);
  const again = [...document.querySelectorAll('[data-open]')].find((x) => x.dataset.open === id);
  if (again) again.focus({ preventScroll: true });
}
// 報告會一直重畫，記住「整盤統計」有沒有展開
$('#reportPanel').addEventListener('toggle', (e) => {
  const k = e.target.dataset && e.target.dataset.keep;
  if (k) cc.open[e.target.open ? 'add' : 'delete'](k);
}, true);

/* ---------------- 開啟頁面時 ---------------- */

loadCcPrefs();
fetch('/api/batch').then((r) => r.json()).then((b) => {
  if (b.running && !b.compare) { // 背景還在分析：接回進度
    if (b.user) $('#ccUser').value = b.user;
    setTab('cc');
    startPolling();
  }
}).catch(() => {});
