'use strict';
/* 棋手對比：抓兩個帳號的棋譜、整盤分析，再把兩人畫在同一張雷達圖上。
   資料來自 /api/compare（算法見 radar.py 的 build_compare）；底圖和提示框與 radar.js 共用。 */

const cmp = { result: null, params: null, polling: null, lastDone: -1 };
const CMP_DEPTH = 12; // 兩人用一樣的深度才公平

const cmpParams = () => ({
  a: $('#cmpA').value.trim(), b: $('#cmpB').value.trim(), tc: $('#cmpTc').value, count: gameCount($('#cmpCount'), 50),
});
function setCmpParams(p) {
  if (p.a) $('#cmpA').value = p.a;
  if (p.b) $('#cmpB').value = p.b;
  if (p.tc) $('#cmpTc').value = p.tc;
  if (p.count) { $('#cmpCount').value = p.count; $('#cmpCount').value = gameCount($('#cmpCount'), 50); }
}
$('#cmpCount').addEventListener('change', () => { $('#cmpCount').value = gameCount($('#cmpCount'), 50); });

function cmpError(msg) {
  $('#cmpError').textContent = msg || '';
  $('#cmpError').hidden = !msg;
}
function cmpProgress(frac, text) {
  $('#cmpProgress').hidden = frac === null;
  if (frac === null) return;
  $('#cmpProgressBar').style.width = Math.round(frac * 100) + '%';
  $('#cmpProgressText').textContent = text;
}
function setCmpBusy(busy) {
  $('#cmpRunBtn').disabled = busy;
  $('#cmpStopBtn').hidden = !busy;
}

/** 檢查輸入並記住；有問題時顯示訊息並回傳 null */
function cmpStart() {
  const p = cmpParams();
  cmpError('');
  if (!p.a || !p.b) { cmpError('請輸入兩個 Chess.com 帳號'); return null; }
  if (p.a.toLowerCase() === p.b.toLowerCase()) { cmpError('兩個帳號相同，請輸入不同的棋手'); return null; }
  try { localStorage.setItem('chess-analyzer-compare', JSON.stringify(p)); } catch { /* 忽略 */ }
  return p;
}

async function loadCompare(p) {
  const r = await fetch(`/api/compare?a=${encodeURIComponent(p.a)}&b=${encodeURIComponent(p.b)}&tc=${p.tc}&limit=${p.count}`);
  if (r.status === 404) throw new Error('伺服器還是舊版，請關掉 start.bat 的視窗後重新啟動。');
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || '無法產生對比');
  if (d.axes[0].a.elo === undefined) throw new Error('伺服器還是舊版，請關掉 start.bat 的視窗後重新啟動。');
  cmp.result = d;
  cmp.params = p;
  const panel = $('#comparePanel');
  panel.hidden = false;
  panel.innerHTML = compareHtml(d, p);
}

async function cmpShow() {
  const p = cmpStart();
  if (!p) return;
  try { await loadCompare(p); } catch (e) { cmpError(e.message); }
}

async function cmpRun() {
  const p = cmpStart();
  if (!p) return;
  setCmpBusy(true);
  try {
    await loadCompare(p); // 先顯示已經分析過的部分
    const lists = [];
    for (const user of [p.a, p.b]) {
      cmpProgress(0, `正在從 Chess.com 抓 ${user} 的棋譜…`);
      const r = await fetch(`/api/chesscom/games?user=${encodeURIComponent(user)}&count=${p.count}&tc=${p.tc}`);
      const d = await r.json();
      if (!r.ok) throw new Error(`${user}：${d.error || '抓取失敗'}`);
      if (!d.games.length) throw new Error(`找不到 ${user} 符合條件的對局`);
      lists.push(d.games.map((g) => g.pgn));
    }
    // 兩人輪流分析，中途停止時雙方的盤數也差不多
    const pgns = [];
    for (let i = 0; i < Math.max(lists[0].length, lists[1].length); i++) {
      lists.forEach((l) => { if (l[i]) pgns.push(l[i]); });
    }
    const r2 = await fetch('/api/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: p.a, depth: CMP_DEPTH, scope: 'full', pgns, compare: p }),
    });
    const b = await r2.json();
    if (!r2.ok) throw new Error(b.error || '無法開始分析');
    pollCompare(p);
  } catch (e) {
    cmpError(e.message);
    setCmpBusy(false);
    cmpProgress(null);
  }
}

function pollCompare(p) {
  clearInterval(cmp.polling);
  cmp.lastDone = -1;
  setCmpBusy(true);
  const tick = async () => {
    let b;
    try { b = await (await fetch('/api/batch')).json(); } catch { return; }
    if (!cmp.polling) return;
    const partial = b.current && b.plies ? b.ply / (b.plies + 1) : 0;
    const refresh = b.done !== cmp.lastDone || !b.running;
    cmp.lastDone = b.done;
    if (b.running) {
      cmpProgress(Math.min(1, (b.done + partial) / b.total), `分析中：第 ${Math.min(b.done + 1, b.total)} / ${b.total} 盤`
        + (b.current ? `（${b.current}，${b.ply} / ${b.plies} 步）` : ''));
    } else {
      clearInterval(cmp.polling);
      cmp.polling = null;
      setCmpBusy(false);
      cmpProgress(1, b.stop ? `已停止：完成 ${b.done} / ${b.total} 盤`
        : `完成 ${b.total} 盤（新分析 ${b.analyzed} 盤，其餘先前已分析過）`);
      if (b.errors && b.errors.length) cmpError('部分對局分析失敗：\n' + b.errors.join('\n'));
      if (typeof refreshHistory === 'function') refreshHistory();
    }
    if (refresh) loadCompare(p).catch((e) => cmpError(e.message));
  };
  cmp.polling = setInterval(tick, 1000);
  tick();
}

/* ---------------- 畫圖 ---------------- */

function compareSvg(d) {
  const { axes } = d;
  const n = axes.length;
  let g = radarGrid(axes, null);
  const pts = {};
  for (const s of ['a', 'b']) {
    pts[s] = axes.map((x, i) => (x[s].score === null ? null : radarPoint(i, n, x[s].score)));
    let one = pts[s].every(Boolean) ? `<polygon class="cmp-area" points="${pts[s].map(xy).join(' ')}"/>` : '';
    // 資料不足的軸不畫點，連線也在那裡斷開
    pts[s].forEach((p, i) => {
      const q = pts[s][(i + 1) % n];
      if (p && q) one += `<line class="cmp-line" x1="${p[0]}" y1="${p[1]}" x2="${q[0]}" y2="${q[1]}"/>`;
    });
    g += `<g class="cmp-${s}">${one}</g>`;
  }
  g += radarTicks(n);
  axes.forEach((x, i) => {
    const { x: lx, y, anchor } = radarLabelAt(i, n);
    const val = (s) => `<tspan class="cmp-${s}">${s === 'a' ? '●' : '■'}</tspan> <tspan${x[s].score === null ? ' class="none"' : ''}>${x[s].score === null ? '–' : Math.round(x[s].score)}</tspan>`;
    g += `<text class="rd-label" x="${lx}" y="${(y - 2).toFixed(1)}" text-anchor="${anchor}">${esc(x.name)}</text>
      <text class="cmp-value" x="${lx}" y="${(y + 14).toFixed(1)}" text-anchor="${anchor}">${val('a')}  ${val('b')}</text>`;
  });
  axes.forEach((x, i) => {
    for (const s of ['a', 'b']) {
      const p = pts[s][i];
      if (!p) continue;
      const shape = s === 'a' ? `<circle class="cmp-glyph rd-dot-at" cx="${p[0]}" cy="${p[1]}" r="5"/>`
        : `<rect class="cmp-glyph rd-dot-at" x="${p[0] - 4.5}" y="${p[1] - 4.5}" width="9" height="9" rx="1"/>`;
      g += `<g class="rd-hit cmp-${s}" data-axis="${i}" tabindex="0" role="img" aria-label="${esc(x.name)}：${esc(d.a.user)} ${x.a.score === null ? '資料不足' : Math.round(x.a.score)}，${esc(d.b.user)} ${x.b.score === null ? '資料不足' : Math.round(x.b.score)}">
        <circle cx="${p[0]}" cy="${p[1]}" r="12" fill="transparent"/>${shape}</g>`;
    }
  });
  return `<svg viewBox="0 32 ${RADAR.size} 378" role="group" aria-label="兩位棋手的十維能力對比">${g}</svg>`;
}

function cmpLack(v, need) {
  if (v.spread !== null) return '誤差太大，需要更多盤';
  return v.n < need ? `${v.n} / ${need} 次` : `只有 ${v.games} 盤`;
}

function compareHtml(d, p) {
  const name = { a: esc(d.a.user), b: esc(d.b.user) };
  const tcText = p.tc === 'all' ? '全部時間制' : TC_LABEL[p.tc];
  const overall = (o) => (!o ? '' : o.elo === null ? '<div class="muted">整體水準推估：資料不足</div>'
    : `<div>整體水準推估 <b class="ov-cmp">${o.low}～${o.high}</b> <span class="muted">（約 ${o.elo}）</span></div>`);
  const player = (s) => `<div class="cmp-player"><span class="cmp-mark ${s}"></span><b>${name[s]}</b>
    <div class="muted">${d[s].games} 盤，其中 ${d[s].fullGames} 盤整盤分析${d[s].elo ? `<br>平均等級分 ${d[s].elo}，對手 ${d[s].oppElo ?? '?'}` : ''}</div>${overall(d[s].overall)}</div>`;
  const head = `<div class="rep-head"><h2>棋手對比</h2><span class="muted">${tcText} · 每人最近 ${p.count} 盤內</span></div>
    <div class="cmp-legend">${player('a')}${player('b')}</div>`;
  const empty = ['a', 'b'].filter((s) => !d[s].games);
  if (empty.length) {
    return `<div class="card">${head}<div class="muted">還沒有 ${empty.map((s) => name[s]).join('、')} 分析過的${p.tc === 'all' ? '' : tcText}對局，請按「抓棋譜並對比」。</div></div>`;
  }

  const both = d.axes.filter((x) => x.diff !== null);
  const wins = (s) => both.filter((x) => x.better === s).sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff)).map((x) => `<b>${esc(x.name)}</b>`).join('、');
  const lines = ['a', 'b'].filter((s) => wins(s)).map((s) => `<span class="cmp-mark ${s}"></span>${name[s]} 明顯較好：${wins(s)}`);
  if (d.overallBetter) lines.unshift(`<span class="cmp-mark ${d.overallBetter}"></span>整體水準：${name[d.overallBetter]} 明顯較高`);
  if (!lines.length && both.length) lines.push('目前各項的差距都在誤差範圍內，還不能說誰比較強。');

  const notes = [];
  const lacking = d.axes.length - both.length;
  if (lacking) {
    notes.push(`有 ${lacking} 項至少一方資料不足，無法比較。除了開局兩項，其他都需要整盤分析；按「抓棋譜並對比」補齊，建議每人 50 盤以上。`);
  }
  const mix = (s) => Object.entries(d[s].timeClasses).sort((x, y) => y[1] - x[1]).map(([t, n]) => `${TC_LABEL[t] || t} ${n}`).join('、');
  if (p.tc === 'all') notes.push(`不同時間制的失誤率差很多，選同一種時間制比較公平。目前 ${name.a}：${mix('a')}；${name.b}：${mix('b')}。`);
  if (d.a.depth && d.b.depth && Math.abs(d.a.depth - d.b.depth) >= 4) {
    notes.push(`兩人的分析深度不同（${d.a.depth} 和 ${d.b.depth}），數字會有一點偏差。`);
  }

  let group = '';
  const rows = d.axes.map((x) => {
    const title = x.group === group ? '' : `<tr class="rd-group"><th>${x.group}</th><th><span class="cmp-mark a"></span>${name.a}</th><th><span class="cmp-mark b"></span>${name.b}</th><th>較好</th></tr>`;
    group = x.group;
    const cell = (v) => (v.score === null ? `<span class="muted">資料不足</span><div class="muted rd-unit">${cmpLack(v, x.need)}</div>`
      : `<b>${Math.round(v.score)}</b> <span class="muted">±${Math.round(v.spread)}</span><div class="muted rd-unit">約 ${Math.round(v.elo / 10) * 10} 分棋手</div>`);
    const verdict = x.diff === null ? '–' : x.better ? `<span class="cmp-mark ${x.better}"></span>${name[x.better]}` : '<span class="muted">差不多</span>';
    return `${title}<tr><td>${esc(x.name)}<div class="muted rd-unit">${esc(x.unit)}</div></td><td>${cell(x.a)}</td><td>${cell(x.b)}</td><td>${verdict}</td></tr>`;
  }).join('');

  return `<div class="card">${head}
    <div class="rd-wrap">
      <div class="rd-chart">${compareSvg(d)}<div class="rd-tip" hidden></div>
        <div class="muted rep-foot">越往外越好。${RADAR_SCALE}。</div></div>
      <div class="rd-side">
        ${lines.length ? `<div class="rd-lines">${lines.map((l) => `<div>${l}</div>`).join('')}</div>` : ''}
        <table class="rep-table cmp-table">${rows}</table>
        <div class="muted rep-foot">分數是拿每位棋手和自己的對手比，再用對手的等級分換算，所以對局難度不同也能互比。等級分以 Chess.com 該時間制為準；資料越少的項目，分數會越靠近那位棋手的等級分。「差不多」表示差距不夠大，可能只是誤差。整體水準推估是拿自己和對手的失誤量比較，不看輸贏，也沒有參考自己的等級分；實際水準約有八成機率在區間內。</div>
      </div>
    </div>
    ${notes.map((t) => `<div class="muted rep-foot">${t}</div>`).join('')}
  </div>`;
}

function compareTip(el) {
  const tip = document.querySelector('#comparePanel .rd-tip');
  if (!tip) return;
  if (!el) { tip.hidden = true; return; }
  const d = cmp.result;
  const x = d.axes[+el.dataset.axis];
  const line = (s) => `${s === 'a' ? '●' : '■'} ${d[s].user}：${x[s].score === null ? '資料不足' : `${Math.round(x[s].score)} 分 ±${Math.round(x[s].spread)}（約 ${Math.round(x[s].elo / 10) * 10} 分棋手）`}`;
  showRadarTip(tip, el, [['rd-tip-v', x.name], ['', line('a')], ['', line('b')],
    ['muted', x.diff === null ? '無法比較' : x.better ? `${d[x.better].user} 明顯較好` : '差距在誤差範圍內']]);
}
['pointerover', 'focusin'].forEach((t) => $('#comparePanel').addEventListener(t, (e) => compareTip(e.target.closest('.rd-hit'))));
$('#comparePanel').addEventListener('focusout', () => compareTip(null));
$('#comparePanel').addEventListener('pointerleave', () => compareTip(null));

$('#cmpRunBtn').addEventListener('click', cmpRun);
$('#cmpShowBtn').addEventListener('click', cmpShow);
$('#cmpStopBtn').addEventListener('click', () => fetch('/api/batch/stop', { method: 'POST' }));
['#cmpA', '#cmpB'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') cmpRun(); }));

/* ---------------- 開啟頁面時 ---------------- */

try {
  setCmpParams(JSON.parse(localStorage.getItem('chess-analyzer-compare') || '{}'));
} catch { /* 忽略 */ }
if (!$('#cmpA').value) $('#cmpA').value = $('#ccUser').value; // 第一次用時先帶入自己的帳號
fetch('/api/batch').then((r) => r.json()).then((b) => {
  if (b.running && b.compare) { // 背景還在分析對比用的對局：接回進度
    setCmpParams(b.compare);
    setTab('compare');
    pollCompare(cmpParams());
  }
}).catch(() => {});
