// View-only tracker: reads the bot's saved results. It cannot trade.
{
const SRC = 'https://raw.githubusercontent.com/claytonscoot/Memebot/data/state.json';
const START = 300;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const usd = (v, d=2) => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d});
const sgn = v => (v >= 0 ? '+$' : '-$') + Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const pct = v => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
const ago = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m/60) + ' hr ago' : Math.round(m/1440) + ' days ago'; };
const short = m => m ? ' <span style="color:var(--mute);font-size:12px">' + esc(String(m).slice(0,4) + '…' + String(m).slice(-4)) + '</span>' : '';
const when = t => new Date(t).toLocaleString([], {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
let S = null;

async function load() {
  try {
    const r = await fetch(SRC + '?t=' + Date.now(), {cache: 'no-store'});
    if (r.status === 404) { $('status').textContent = 'The bot hasn\'t saved its first results yet. Check back in about 10 minutes.'; return; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    S = await r.json(); render();
  } catch (e) { $('status').textContent = 'Couldn\'t load results (' + e.message + '). Tap Refresh to try again.'; }
}

function render() {
  const eq = S.equity ?? S.cash, d = eq - START;
  const stale = Date.now() - S.updated > 30 * 60e3;
  $('status').innerHTML = (stale ? '<b>The bot seems stopped.</b> ' : '<b>Running.</b> ') + 'Last update ' + esc(ago(S.updated)) + '. Started ' + esc(when(S.started || S.curve[0][0])) + '.' + (S.lastError ? ' Last check had a problem: ' + esc(S.lastError) + '.' : '');
  $('equity').textContent = usd(eq);
  $('pnl').textContent = sgn(d) + ' (' + pct(d / START * 100) + ')'; $('pnl').className = 'chg ' + (d >= 0 ? 'up' : 'dn');
  $('cash').textContent = usd(S.cash);
  $('ntr').textContent = S.closed.length;
  const wins = S.closed.filter(t => t.pnl > 0).length;
  $('wr').textContent = S.closed.length ? Math.round(wins / S.closed.length * 100) + '%' : '–';
  $('fees').textContent = usd(S.fees); $('slip').textContent = usd(S.slip); $('rugs').textContent = S.rugs;
  $('openT').innerHTML = S.pos.map(p => { const v = (p.value ?? p.cost) - p.cost; return `<tr><td>${esc(p.symbol)}${short(p.mint)}</td><td>${usd(p.cost)}</td><td>${usd(p.value ?? p.cost)}</td><td class="${v>=0?'up':'dn'}">${sgn(v)}</td><td>${Math.round((S.updated-p.at)/60e3)}m</td></tr>`; }).join('');
  $('openE').hidden = S.pos.length > 0;
  $('closedT').innerHTML = S.closed.slice(0, 80).map(t => `<tr><td>${esc(t.symbol)}${short(t.mint)}</td><td class="${t.pnl>=0?'up':'dn'}">${sgn(t.pnl)}</td><td>${usd(t.costs)}</td><td class="n">${esc(t.why)}</td></tr>`).join('');
  $('closedE').hidden = S.closed.length > 0;
  const rs = Object.entries(S.reasons || {}).sort((a, b) => b[1] - a[1]), mx = Math.max(1, ...rs.map(r => r[1]));
  if (rs.length) $('reasons').innerHTML = rs.map(([r, n]) => `<div><div>${esc(r)}<div class="bar"><i style="width:${n/mx*100}%"></i></div></div><b>${n}</b></div>`).join('');
  $('log').innerHTML = (S.log || []).slice(0, 150).map(l => Array.isArray(l) ? `<li>${esc(when(l[0]))}  ${esc(l[1])}</li>` : `<li>${esc(l)}</li>`).join('');
  const c = S.cfg || {};
  const rows = [['Dollars per trade', usd(c.size,0)], ['Max coins held', c.maxPos], ['Take profit', c.tp + '%'], ['Stop loss', c.sl + '%'], ['Trailing stop (after +5%)', c.trail + '%'], ['Sell anyway after', c.maxHold + ' min'], ['Swap fee per side', c.fee + '%'], ['Network fee per trade', usd(c.netFee)], ['Min liquidity', usd(c.minLiq,0)], ['Min holders', c.minHolders], ['Min coin age', c.minAge + ' hr'], ['Max held by top 10 wallets', c.maxTop + '%'], ['Mint and freeze must be off', c.needAudit ? 'Yes' : 'No'], ['Skip lookalike names', c.skipLook ? 'Yes' : 'No']];
  $('setList').innerHTML = rows.map(([k, v]) => `<div>${esc(k)}<b>${esc(v)}</b></div>`).join('');
  draw();
}

const chart = $('chart');
function draw() {
  if (!S) return;
  const W = chart.clientWidth, H = chart.clientHeight; if (!W) return;
  const pts = S.curve, L = 52, R = 10, T = 12, B = 24;
  const vals = pts.map(p => p[1]).concat(START);
  let lo = Math.min(...vals), hi = Math.max(...vals); const pad = Math.max((hi - lo) * 0.15, 3); lo -= pad; hi += pad;
  const t0 = pts[0][0], t1 = Math.max(pts[pts.length-1][0], t0 + 60e3);
  const x = t => L + (t - t0) / (t1 - t0) * (W - L - R), y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const step = Math.max(1, Math.floor(pts.length / (W * 1.5)));
  const line = pts.filter((_, i) => i % step === 0 || i === pts.length - 1).map(p => x(p[0]).toFixed(1) + ',' + y(p[1]).toFixed(1)).join(' ');
  const last = pts[pts.length-1][1], col = last >= START ? 'var(--up)' : 'var(--dn)';
  const ticks = [lo + pad, START, hi - pad].filter((v, i, a) => a.findIndex(w => Math.abs(w - v) < (hi-lo)*0.08) === i);
  const long = t1 - t0 > 20 * 3.6e6;
  const fmtT = t => long ? new Date(t).toLocaleDateString([], {month:'short', day:'numeric'}) : new Date(t).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
  chart.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="font:13px Geist,system-ui,sans-serif">
    ${ticks.map(v => `<line x1="${L}" x2="${W-R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--rule)" ${v===START?'stroke-dasharray="4 4"':''}/><text x="${L-6}" y="${y(v)+4}" text-anchor="end" fill="var(--mute)">${usd(v,0)}</text>`).join('')}
    <text x="${L}" y="${H-4}" fill="var(--mute)">${fmtT(t0)}</text><text x="${W-R}" y="${H-4}" fill="var(--mute)" text-anchor="end">${fmtT(t1)}</text>
    <polyline points="${line}" fill="none" stroke="${col}" stroke-width="2.5" stroke-linejoin="round"/>
    <circle cx="${x(pts[pts.length-1][0])}" cy="${y(last)}" r="4" fill="var(--acc)"/>
  </svg>`;
}
const chartRO = new ResizeObserver(draw); chartRO.observe(chart);
$('refreshBtn').addEventListener('click', load);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });
setInterval(load, 60000);
load();
}
