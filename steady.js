// View-only page for the STEADY bot. It cannot trade.
{
const COIN = (new URLSearchParams(location.search).get('coin') || 'steady').replace(/[^a-z0-9]/g, '');
const SRC = 'https://raw.githubusercontent.com/claytonscoot/Memebot/' + COIN + '-data/' + COIN + '.json';
document.title = COIN.toUpperCase() + ' Bot'; document.querySelector('h1').firstChild.textContent = COIN.toUpperCase() + ' Bot ';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const usd = (v, d=2) => v == null || !isFinite(v) ? '–' : (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d});
const sgn = v => (v >= 0 ? '+$' : '-$') + Math.abs(v).toFixed(2);
const ago = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m/60) + ' hr ago' : Math.round(m/1440) + ' days ago'; };
const when = t => new Date(t).toLocaleString([], {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
const dur = ms => { const m = Math.round(ms / 60e3); return m < 60 ? m + 'm' : Math.floor(m/60) + 'h ' + (m%60) + 'm'; };

async function load() {
  try {
    const r = await fetch(SRC + '?t=' + Date.now(), {cache: 'no-store'});
    if (r.status === 404) { $('status').textContent = 'The bot hasn\'t saved its first results yet. Check back in about 10 minutes.'; return; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    render(await r.json());
  } catch (e) { $('status').textContent = 'Couldn\'t load results (' + e.message + '). Tap Refresh to try again.'; }
}
function render(S) {
  const c = S.cfg || {}, start = c.budget || 100, eq = S.equity ?? start, d = S.totalPnl || 0;
  const live = S.mode === 'live';
  $('mode').textContent = live ? 'LIVE MONEY' : 'PAPER (FAKE MONEY)';
  const stale = Date.now() - S.updated > 30 * 60e3;
  $('status').innerHTML = (stale ? '<b>The bot seems stopped.</b> ' : '<b>Running.</b> ') + 'Last update ' + esc(ago(S.updated)) + '.' + (S.wallet ? ' Bot wallet ' + esc(S.wallet.slice(0,4) + '…' + S.wallet.slice(-4)) + '.' : '') + (S.lastError ? ' Last check had a problem: ' + esc(S.lastError) : '');
  $('equity').textContent = usd(eq);
  $('pnl').textContent = sgn(d) + ' total'; $('pnl').className = 'chg ' + (d >= 0 ? 'up' : 'dn');
  $('price').textContent = S.mcap ? '$' + Math.round(S.mcap / 1000) + 'K' : '–';
  $('today').textContent = S.day ? sgn(S.day.pnl) : '–';
  $('buys').textContent = S.day ? S.day.buys + ' of ' + c.maxBuysPerDay : '–';
  $('ntr').textContent = S.closed.length;
  $('wr').textContent = S.closed.length ? Math.round(S.closed.filter(t => t.pnl > 0).length / S.closed.length * 100) + '%' : '–';
  $('liq').textContent = usd(S.info?.liq, 0);
  $('doing').textContent = 'Right now: ' + (S.waiting || '–');
  $('mint').textContent = S.mint;
  const p = S.pos;
  $('openT').innerHTML = p ? `<tr><td>${usd(p.cost)}</td><td>${usd(p.value)}</td><td class="${p.value>=p.cost?'up':'dn'}">${sgn((p.value??p.cost)-p.cost)}</td><td>${dur(S.updated-p.at)}</td></tr>` : '';
  $('openE').hidden = !!p;
  $('closedT').innerHTML = S.closed.slice(0, 100).map(t => `<tr><td>${esc(when(t.at))}</td><td class="${t.pnl>=0?'up':'dn'}">${sgn(t.pnl)}</td><td class="n">${esc(t.why)}</td></tr>`).join('');
  $('closedE').hidden = S.closed.length > 0;
  const K = v => v ? '$' + Math.round(v / 1000) + 'K' : 'not set';
  const R = [['Most it will ever risk', usd(c.budget,0) + ' (all bots together: $20)'], ['Each buy', usd(c.buySize,0)], c.dipFromHighPct ? ['Buys when price is', c.dipFromHighPct + '% under its 24h high'] : ['Buys when market cap drops to', K(c.buyAtMcap)], ['Sells at', '+' + c.takeProfitPct + '% from its buy price'], ['Hard stop', '-' + c.stopLossPct + '% from its buy price'], ['After any sell', 'waits ' + c.waitAfterSellMin + ' min'], ['Max slippage', c.maxSlippagePct + '%'], ['Stops for good after losing', usd(c.totalLossLimit,0)], ['Max buys a day', c.maxBuysPerDay]];
  $('rules').innerHTML = R.map(([k, v]) => `<div><span>${esc(k)}</span>${esc(v)}</div>`).join('');
  $('log').textContent = (S.log || []).slice(0, 60).map(([t, m]) => new Date(t).toLocaleTimeString([], {hour:'numeric', minute:'2-digit'}) + '  ' + m).join('\n');
  chart(S.hist || []);
}
function chart(h) {
  const el = $('chart'); if (h.length < 2) { el.innerHTML = '<p class="empty">Collecting prices…</p>'; return; }
  const W = 600, H = 220, xs = h.map(p => p[0]), ys = h.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys) || 1, dy = (y1 - y0) || y1 * 0.01;
  const pts = h.map(([t, v]) => ((t - x0) / (x1 - x0 || 1) * W).toFixed(1) + ',' + (H - 10 - (v - y0) / dy * (H - 20)).toFixed(1)).join(' ');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="var(--acc)" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
}
$('refreshBtn').onclick = load;
load(); setInterval(load, 60e3);
}
