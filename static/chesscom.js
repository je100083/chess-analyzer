'use strict';
/* Chess.com 抓棋譜、背景批次分析、弱點報告。
   和 app.js 共用全域的 $、esc、state、analyze()、go()。 */

const cc = { games: [], user: '', polling: null, lastDone: -1 };
const TC_LABEL = { bullet: '子彈棋', blitz: '閃電棋', rapid: '快棋', daily: '每日棋', unknown: '其他', all: '全部' };
const RESULT_LABEL = { win: '勝', draw: '和', loss: '負', unknown: '?' };
const PHASE_LABEL = { opening: '開局', middlegame: '中局', endgame: '殘局' };

/* ---------------- 分頁 ---------------- */

function setTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('#tabPgn').hidden = name !== 'pgn';
  $('#tabCc').hidden = name !== 'cc';
  try { localStorage.setItem('chess-analyzer-tab', name); } catch { /* 忽略 */ }
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setTab(t.dataset.tab)));

/* ---------------- 設定記憶 ---------------- */

function loadCcPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('chess-analyzer-cc') || '{}');
    if (p.user) $('#ccUser').value = p.user;
    if (p.tc) $('#ccTc').value = p.tc;
    if (p.count) $('#ccCount').value = p.count;
    if (p.depth) $('#ccDepth').value = p.depth;
    const tab = localStorage.getItem('chess-analyzer-tab');
    if (tab) setTab(tab);
  } catch { /* 忽略 */ }
}
function saveCcPrefs() {
  try {
    localStorage.setItem('chess-analyzer-cc', JSON.stringify({
      user: $('#ccUser').value.trim(), tc: $('#ccTc').value, count: $('#ccCount').value, depth: $('#ccDepth').value,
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
  return { user: $('#ccUser').value.trim(), tc: $('#ccTc').value, count: +$('#ccCount').value, depth: +$('#ccDepth').value || 12 };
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
      body: JSON.stringify({ user: d.user, depth: p.depth, pgns: d.games.map((g) => g.pgn) }),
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
    const done = g.cached || i < doneCount;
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
  openPgnAt(g.pgn, 0, row.classList.contains('pending') ? null : +$('#ccDepth').value);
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
    renderReport(rep, p);
  } catch (e) {
    if (!quiet) ccError(e.message);
  }
}

const pct = (v) => (v === null || v === undefined ? '–' : `${v}%`);
const bar = (v, cls = '') => `<span class="hbar ${cls}"><span style="width:${Math.max(0, Math.min(100, v || 0))}%"></span></span>`;

function renderReport(rep, p) {
  const panel = $('#reportPanel');
  panel.hidden = false;
  if (!rep.games) {
    panel.innerHTML = `<div class="card"><div class="rep-head"><h2>${esc(rep.user)} 的弱點報告</h2></div>
      <div class="muted">還沒有 ${esc(rep.user)}${p.tc !== 'all' ? `（${TC_LABEL[p.tc]}）` : ''} 分析過的對局，先按「抓棋譜並分析」。</div></div>`;
    return;
  }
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
    ? rep.insights.map((x, i) => `<div class="insight">
        <div class="insight-n">${i + 1}</div>
        <div><div class="insight-t">${esc(x.title)}</div>
          <div class="insight-d">${esc(x.detail)}</div>
          <div class="insight-a"><b>建議：</b>${esc(x.advice)}</div></div></div>`).join('')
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

  const openRows = rep.openings.map((r) => `<tr>
      <td>${r.color === 'white' ? '○' : '●'}</td><td class="op-name">${esc(r.name)}</td><td>${r.games}</td>
      <td class="${(r.score ?? 50) <= 35 && r.games >= 3 ? 'warn' : ''}">${pct(r.score)}</td><td>${pct(r.acc)}</td>
      <td class="${(r.wp20 ?? 50) <= 40 ? 'warn' : ''}">${r.wp20 === null ? '–' : r.wp20 + '%'}</td></tr>`).join('');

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

  panel.innerHTML = `
    <div class="card">
      <div class="rep-head">
        <h2>${esc(rep.user)} 的弱點報告</h2>
        <span class="muted">最近 ${rep.games} 盤${p.tc !== 'all' ? ` · ${TC_LABEL[p.tc]}` : ''} · 只統計你自己走的 ${o.moves} 步</span>
        <span class="spacer"></span>
        <button class="btn small" id="repClose">收起</button>
      </div>
      <div class="tiles">${tiles}</div>
      <h3 class="rep-sub">主要弱點</h3>
      <div class="insights">${insights}</div>
    </div>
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
    <div class="card rep-card"><h3>開局表現</h3>
      <table class="rep-table openings"><tr><th></th><th>開局</th><th>盤數</th><th>得分率</th><th>準確度</th><th title="第 10 回合時你的勝率">10 回合後勝率</th></tr>${openRows}</table></div>
    <div class="card rep-card"><h3>最嚴重的失誤 <span class="muted rep-hint">點一下打開那盤棋，直接跳到那一步</span></h3>${worstRows}</div>
    <div class="card rep-card"><details><summary><b>這份報告包含的對局</b> <span class="muted">（${rep.recentGames.length}）</span></summary>
      <div class="recent">${recentRows}</div></details></div>`;
}

$('#reportPanel').addEventListener('click', (e) => {
  if (e.target.closest('#repClose')) { $('#reportPanel').hidden = true; return; }
  const row = e.target.closest('[data-key][data-ply]');
  if (row) openRecordAt(row.dataset.key, +row.dataset.ply);
});

/* ---------------- 開啟頁面時 ---------------- */

loadCcPrefs();
fetch('/api/batch').then((r) => r.json()).then((b) => {
  if (b.running) { // 背景還在分析：接回進度
    if (b.user) $('#ccUser').value = b.user;
    setTab('cc');
    startPolling();
  }
}).catch(() => {});
