'use strict';
/* 十維能力雷達圖。資料來自 /api/report 的 radar（算法見 radar.py）。 */

const RADAR = { size: 440, r: 135, min: 0, max: 100 }; // 圓心 = 0 分、外圈 = 100 分
const RADAR_GROUPS = { 開局: 1, 戰術: 2, 局面: 3, 實戰: 4 };
const RADAR_ADVICE = {
  knowledge: '把常下的 1～2 套開局前 8 步弄熟，先求不在熟悉的局面吃虧。',
  response: '對方走出沒看過的著法時先停下來：這步有沒有漏洞？沒有的話，照原則出子、入堡。',
  alertness: '對方每走一步，先問「這步留下了什麼弱點」，再想自己的計畫。',
  calculation: '多做需要算 3～4 步的戰術題，關鍵局面把對方最強的回應算完再走。',
  defence: '走子前固定檢查：對方下一步有沒有將軍、吃子或雙重攻擊？',
  positional: '看有講解的大師對局，練習在平靜局面找出位置最差的子並改善它。',
  endgame: '從王兵殘局和車兵殘局開始練，這兩種最常出現。',
  time: '開局和簡單局面走快一點，把時間留給中局；也可以多下有加秒的時間制。',
  conversion: '領先時先求穩：換子、消除對方的反擊，不必找最漂亮的贏法。',
  resistance: '落後時找最讓對方為難的著法，保留子力和複雜度，不要急著換子。',
};

function radarLack(a) {
  if (a.spread !== null) return '誤差太大，需要更多盤';
  return a.n < a.need ? `${a.n} / ${a.need} 次` : `只有 ${a.games} 盤`;
}

const RADAR_SCALE = '1000 分的棋手是 50 分，2000 分是 75 分，3000 分是 100 分';

function radarPoint(i, n, score) {
  const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
  const v = Math.max(RADAR.min, Math.min(RADAR.max, score));
  const d = (RADAR.r * (v - RADAR.min)) / (RADAR.max - RADAR.min);
  return [RADAR.size / 2 + d * Math.cos(a), RADAR.size / 2 + d * Math.sin(a)];
}
const xy = (p) => p.map((v) => v.toFixed(1)).join(',');

/** 底圖：同心圈和軸線；base 是粗虛線的分數（自己的等級分），沒有就不畫 */
function radarGrid(axes, base) {
  const n = axes.length;
  const c = RADAR.size / 2;
  const ring = (s) => axes.map((_, i) => xy(radarPoint(i, n, s))).join(' ');
  let g = [25, 50, 75, 100].map((s) => `<polygon class="rd-ring" points="${ring(s)}"/>`).join('');
  g += axes.map((_, i) => {
    const [x, y] = radarPoint(i, n, RADAR.max);
    return `<line class="rd-ring" x1="${c}" y1="${c}" x2="${x}" y2="${y}"/>`;
  }).join('');
  if (base) g += `<polygon class="rd-base" points="${ring(base)}"/>`;
  return g;
}

/** 刻度數字畫在最上層，放在第一、二條軸中間才不會和資料點重疊 */
function radarTicks(n) {
  return [0, 25, 50, 75, 100].map((s) => {
    const p = radarPoint(0, n, s);
    const q = radarPoint(1, n, s);
    return `<text class="rd-tick" x="${((p[0] + q[0]) / 2).toFixed(1)}" y="${((p[1] + q[1]) / 2 + 3.5).toFixed(1)}" text-anchor="middle">${s}</text>`;
  }).join('');
}

function radarLabelAt(i, n) {
  const c = RADAR.size / 2;
  const ang = -Math.PI / 2 + (2 * Math.PI * i) / n;
  const vertical = Math.abs(Math.cos(ang)) < 0.1;
  return {
    x: (c + (RADAR.r + 20) * Math.cos(ang)).toFixed(1),
    // 正上、正下的標籤要多讓開一點，才不會壓到色弧
    y: c + (RADAR.r + 24) * Math.sin(ang) + (vertical ? (Math.sin(ang) < 0 ? -10 : 8) : 0),
    anchor: vertical ? 'middle' : Math.cos(ang) > 0 ? 'start' : 'end',
  };
}

function radarSvg(axes, base) {
  const n = axes.length;
  const c = RADAR.size / 2;
  let g = radarGrid(axes, base);

  // 外圈的分組色弧
  const arc = (from, to, group) => {
    const R = RADAR.r + 9;
    const at = (i) => {
      const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
      return `${(c + R * Math.cos(a)).toFixed(1)} ${(c + R * Math.sin(a)).toFixed(1)}`;
    };
    return `<path class="rd-arc" style="stroke:var(--rd-${RADAR_GROUPS[group]})" d="M${at(from - 0.42)} A${R} ${R} 0 0 1 ${at(to + 0.42)}"/>`;
  };
  for (let i = 0; i < n;) {
    let j = i;
    while (j + 1 < n && axes[j + 1].group === axes[i].group) j++;
    g += arc(i, j, axes[i].group);
    i = j + 1;
  }

  // 資料不足的軸不畫點，連線也在那裡斷開，避免看起來像 0 分
  const known = axes.map((a, i) => (a.score === null ? null : radarPoint(i, n, a.score)));
  if (known.every(Boolean)) g += `<polygon class="rd-area" points="${known.map(xy).join(' ')}"/>`;
  known.forEach((p, i) => {
    const q = known[(i + 1) % n];
    if (p && q) g += `<line class="rd-line" x1="${p[0]}" y1="${p[1]}" x2="${q[0]}" y2="${q[1]}"/>`;
  });
  axes.forEach((a, i) => {
    if (!known[i]) return;
    const [x1, y1] = radarPoint(i, n, a.score - a.spread);
    const [x2, y2] = radarPoint(i, n, a.score + a.spread);
    g += `<line class="rd-err" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  });
  g += radarTicks(n);
  axes.forEach((a, i) => {
    const { x, y, anchor } = radarLabelAt(i, n);
    g += `<text class="rd-label" x="${x}" y="${(y - 2).toFixed(1)}" text-anchor="${anchor}">${esc(a.name)}</text>
      <text class="rd-value${a.score === null ? ' none' : ''}" x="${x}" y="${(y + 14).toFixed(1)}" text-anchor="${anchor}">${a.score === null ? '資料不足' : Math.round(a.score)}</text>`;
    if (known[i]) {
      g += `<g class="rd-hit" data-axis="${i}" tabindex="0" role="img" aria-label="${esc(a.name)} ${Math.round(a.score)} 分">
        <circle cx="${known[i][0]}" cy="${known[i][1]}" r="13" fill="transparent"/>
        <circle class="rd-dot" cx="${known[i][0]}" cy="${known[i][1]}" r="4.5"/></g>`;
    }
  });
  return `<svg viewBox="0 32 ${RADAR.size} 378" role="group" aria-label="十維能力雷達圖">${g}</svg>`;
}

/** 整體水準：只看著法品質推估的等級分區間，和實際等級分對照 */
function overallHtml(o) {
  if (!o) return '';
  if (o.elo === null) {
    return `<div class="ov"><div class="ov-main"><div class="tile-k">整體水準推估</div><div class="ov-none muted">資料不足</div></div>
      <div class="ov-side muted">需要更多整盤分析的對局（目前 ${o.games} 盤），建議 50 盤以上。</div></div>`;
  }
  const verdict = {
    match: '你的平均等級分落在這個區間內，兩者相符。',
    above: '著法品質高於你目前的等級分，等級分可能還有上升空間。',
    below: '著法品質低於你目前的等級分；你可能更擅長時間運用，或在關鍵時刻把握得比較好。',
  }[o.verdict];
  const from = Math.min(o.low, o.rating) - 60;
  const to = Math.max(o.high, o.rating) + 60;
  const at = (v) => `${((100 * (v - from)) / (to - from)).toFixed(1)}%`;
  return `<div class="ov">
    <div class="ov-main"><div class="tile-k">整體水準推估</div><div class="tile-v">${o.low}～${o.high}</div>
      <div class="tile-sub muted">最可能約 ${o.elo} 分</div></div>
    <div class="ov-side">
      <div class="ov-bar" role="img" aria-label="推估 ${o.low} 到 ${o.high} 分，最可能 ${o.elo} 分；平均等級分 ${o.rating} 分">
        <span class="ov-up" style="left:${at(o.elo)}">推估 ${o.elo}</span>
        <span class="ov-track"></span>
        <span class="ov-range" style="left:${at(o.low)};right:calc(100% - ${at(o.high)})"></span>
        <span class="ov-dot" style="left:${at(o.elo)}"></span>
        <span class="ov-tick" style="left:${at(o.rating)}"></span>
        <span class="ov-down muted" style="left:${at(o.rating)}">等級分 ${o.rating}</span>
      </div>
      <div>${verdict}</div>
      <div class="muted rep-foot">拿你和對手的失誤量比較，再用對手的等級分換算；不看輸贏，也沒有參考你自己的等級分。實際水準約有八成機率在這個區間內${o.mixed ? '；目前混了不同時間制，選單一時間制會比較準' : ''}。</div>
    </div>
  </div>`;
}

function radarHtml(rd) {
  if (!rd || !rd.games) return '';
  const known = rd.axes.filter((a) => a.score !== null);
  // level 由伺服器判斷：和自己的等級分相比，差距明確大於誤差才算
  const gap = (a) => Math.abs(a.elo - a.rating);
  const weak = known.filter((a) => a.level === 'weak').sort((a, b) => gap(b) - gap(a)).slice(0, 3);
  const strong = known.filter((a) => a.level === 'strong').sort((a, b) => gap(b) - gap(a)).slice(0, 3);
  const names = (list) => list.map((a) => `<b>${esc(a.name)}</b>（${Math.round(a.score)}）`).join('、');
  const lines = [];
  if (strong.length) lines.push(`高於自己的等級分：${names(strong)}`);
  if (weak.length) {
    lines.push(`低於自己的等級分：${names(weak)}`);
    lines.push(`<span class="muted">${esc(weak[0].name)}：${esc(RADAR_ADVICE[weak[0].key])}</span>`);
  }
  if (!weak.length && !strong.length && known.length) lines.push('目前各項和你的等級分都差不多，還不能說是強項或弱項。');

  const missing = rd.axes.length - known.length;
  const notes = [];
  if (missing) {
    notes.push(`有 ${missing} 項資料不足。除了開局兩項，其他都需要整盤分析，目前有 ${rd.fullGames} 盤；把「範圍」改成「整盤」再分析，建議累積到 50 盤以上；「劣勢抵抗」和「時間管理」需要更多。`);
  }
  if (rd.missingGaps) {
    notes.push(`有 ${rd.missingGaps} 盤是舊版的整盤分析，缺少「戰術計算」和「局面理解」的資料；範圍選「整盤」、深度不高於當時的設定，再按一次「抓棋譜並分析」就會快速補算。`);
  }

  let group = '';
  const rows = rd.axes.map((a) => {
    const head = a.group === group ? '' : `<tr class="rd-group"><th><span class="rd-key" style="background:var(--rd-${RADAR_GROUPS[a.group]})"></span>${a.group}</th><th>你</th><th>同分棋手</th><th>分數</th></tr>`;
    group = a.group;
    const val = (v) => (v === null ? '–' : `${v}%`);
    return `${head}<tr><td>${esc(a.name)}<div class="muted rd-unit">${esc(a.unit)}</div></td>
      <td>${val(a.value)}</td><td>${val(a.expected)}</td>
      <td class="nowrap">${a.score === null ? `<span class="muted">資料不足</span><div class="muted rd-unit">${radarLack(a)}</div>` : `<b>${Math.round(a.score)}</b> <span class="muted">±${Math.round(a.spread)}</span><div class="muted rd-unit">約 ${Math.round(a.elo / 10) * 10} 分棋手</div>`}</td></tr>`;
  }).join('');

  const sharp = rd.sharp;
  const times = (s) => (s.sharp !== null && s.calm ? `${(s.sharp / s.calm).toFixed(1)} 倍` : '–');
  const extra = rd.fullGames >= 8 ? `<div class="tiles rd-extra">
      <div class="tile"><div class="tile-k">複雜局面的失誤率</div><div class="tile-v">${times(sharp.me)}</div>
        <div class="tile-sub muted">相對於平靜局面；對手是 ${times(sharp.opp)}</div></div>
      <div class="tile"><div class="tile-k">每盤表現的波動</div><div class="tile-v">${rd.stability.me === null ? '–' : `±${rd.stability.me}`}</div>
        <div class="tile-sub muted">每盤準確度的標準差，越小越穩；對手是 ${rd.stability.opp === null ? '–' : `±${rd.stability.opp}`}</div></div></div>` : '';

  const elo = rd.myElo && rd.oppElo ? ` · 平均等級分 ${rd.myElo}，對手 ${rd.oppElo}` : '';
  return `<div class="card">
    <div class="rep-head"><h2>能力雷達圖</h2><span class="muted">${rd.games} 盤，其中 ${rd.fullGames} 盤整盤分析${elo}</span></div>
    ${overallHtml(rd.overall)}
    <div class="rd-wrap">
      <div class="rd-chart">${radarSvg(rd.axes, rd.myScore)}<div class="rd-tip" hidden></div>
        <div class="muted rep-foot">${RADAR_SCALE}。粗虛線是你的平均等級分${rd.myScore === null ? '' : `（${Math.round(rd.myScore)} 分）`}：在外側表示這項比你的等級分強，在內側表示較弱。細線是誤差範圍。</div></div>
      <div class="rd-side">
        ${lines.length ? `<div class="rd-lines">${lines.map((l) => `<div>${l}</div>`).join('')}</div>` : ''}
        <table class="rep-table">${rows}</table>
        <div class="muted rep-foot">「你」和「同分棋手」（和你等級分相同的人通常的水準）的數字都是越低越好。等級分以 Chess.com 該時間制為準；資料越少的項目，分數會越靠近你的等級分。</div>
      </div>
    </div>
    ${extra}
    ${notes.map((t) => `<div class="muted rep-foot">${t}</div>`).join('')}
  </div>`;
}

/* 滑鼠移到或用鍵盤選到某一點時顯示細節 */
function radarTip(el) {
  const tip = document.querySelector('#reportPanel .rd-tip');
  if (!tip) return;
  if (!el) { tip.hidden = true; return; }
  const a = cc.report.radar.axes[+el.dataset.axis];
  showRadarTip(tip, el, [
    ['rd-tip-v', `${Math.round(a.score)} 分 ±${Math.round(a.spread)}`],
    ['', a.name],
    ['', `約 ${Math.round(a.elo / 10) * 10} 分棋手的水準`],
    ['muted', `你 ${a.value}% · 同分棋手 ${a.expected}%`],
    ['muted', `${a.games} 盤，你有 ${a.n} 次`],
  ]);
}

/** 把提示框放在 el 這個資料點上方；lines 是 [class, 文字] */
function showRadarTip(tip, el, lines) {
  tip.textContent = '';
  lines.forEach(([cls, text]) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; tip.append(d); });
  tip.hidden = false;
  const box = tip.parentElement.getBoundingClientRect();
  const p = el.querySelector('.rd-dot, .rd-dot-at').getBoundingClientRect();
  const left = p.left - box.left + p.width / 2 - tip.offsetWidth / 2;
  tip.style.left = `${Math.max(0, Math.min(box.width - tip.offsetWidth, left))}px`;
  tip.style.top = `${p.top - box.top - tip.offsetHeight - 8}px`;
}
['pointerover', 'focusin'].forEach((t) => $('#reportPanel').addEventListener(t, (e) => radarTip(e.target.closest('.rd-hit'))));
$('#reportPanel').addEventListener('focusout', () => radarTip(null));
$('#reportPanel').addEventListener('pointerleave', () => radarTip(null));
