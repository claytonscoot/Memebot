// One view-only dashboard for every bot. It cannot trade.
{
var depSol = null, solNowPx = null, lastLivePnl = null, walletNet = null, lastWallet = null, lastCoins = null, deposited = null, SNAP = null;
const RAW = 'https://raw.githubusercontent.com/claytonscoot/Memebot/';
const BOTS = [
  {key: 'steady', name: 'STEADY', src: 'steady-data/steady.json', page: 'steady.html', fresh: true},
  {key: 'job', name: 'JOB', src: 'job-data/job.json', page: 'steady.html?coin=job', fresh: true},
  {key: 'si', name: 'SI', src: 'si-data/si.json', page: 'steady.html?coin=si', fresh: true},
  {key: 'lean', name: 'LEAN', src: 'lean-data/lean.json', page: 'steady.html?coin=lean', fresh: true},
  {key: 'warren', name: 'WARREN', src: 'warren-data/warren.json', page: 'steady.html?coin=warren', fresh: true},
  {key: 'stank', name: 'STANK', src: 'stank-data/stank.json', page: 'steady.html?coin=stank', fresh: true},
  {key: 'float', name: 'FLOAT', src: 'float-data/float.json', page: 'steady.html?coin=float', fresh: true},
  {key: 'jimmy', name: 'JIMMY', src: 'jimmy-data/jimmy.json', page: 'jimmy.html'},
  {key: 'scalper', name: 'Practice scalper', src: 'data/state.json', page: 'index.html'}
];
const GOAL = 375;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const usd = (v, d=2) => v == null || !isFinite(v) ? '–' : (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d});
const sgn = v => !isFinite(v) ? '–' : (v >= 0 ? '+$' : '-$') + Math.abs(v).toFixed(2);
const ago = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m/60) + ' hr ago' : Math.round(m/1440) + ' days ago'; };
const when = t => new Date(t).toLocaleString([], {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
const px = v => v ? '$' + Number(v).toPrecision(4) : '–';
const kmc = v => v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : '$' + Math.round(v / 1e3) + 'K';
const supplyOf = S => S?.info?.supply || (S?.mcap && S?.price ? S.mcap / S.price : null);
// "$111K MC ($0.0001215)": market cap first, price second
const mc = (S, v) => { if (!v) return '–'; const s = supplyOf(S); return s ? `${kmc(v * s)} MC <span class="sub">(${px(v)})</span>` : px(v); };

// raw.githubusercontent.com can be up to 5 minutes behind, so real-money bots are read from
// GitHub's API (always current; 60 reads an hour per phone, so it refreshes every 2.5 min).
const API = 'https://api.github.com/repos/claytonscoot/Memebot/contents/';
// The always-on server (Render) serves live results the moment they change, once it is the one trading.
const LIVESRV = 'https://memebot-live-bots.onrender.com/state/';
let SRV_OK = 0, SRV_FAIL = 0;
async function fromServer(src) {
  try { const r = await fetch(LIVESRV + src + '?t=' + Date.now(), {cache: 'no-store', signal: AbortSignal.timeout(6000)}); if (r.ok) { SRV_OK++; const j = await r.json(); if (j && Object.keys(j).length) return j; } else SRV_FAIL++; } catch (e) { SRV_FAIL++; }
  return null;
}
async function get(b) {
  const s = await fromServer(b.src); if (s) return s;
  if (b.fresh) {
    try {
      const [branch, file] = b.src.split('/');
      const r = await fetch(API + file + '?ref=' + branch + '&t=' + Date.now(), {headers: {accept: 'application/vnd.github.raw'}, cache: 'no-store'});
      if (r.ok) return await r.json();
    } catch (e) {}
  }
  try { const r = await fetch(RAW + b.src + '?t=' + Date.now(), {cache: 'no-store'}); if (!r.ok) return null; return await r.json(); } catch (e) { return null; }
}
let PARKED = new Map();
async function load() {
  // auto-added coins (from the screener, after passing their own backtest)
  let auto = [];
  auto = await fromServer('auto-data/coins.json');
  if (!auto) { auto = []; try { const r = await fetch(RAW + 'auto-data/coins.json?t=' + Date.now(), {cache: 'no-store'}); if (r.ok) auto = await r.json(); } catch (e) {} }
  const bounce = (await fromServer('bounce-data/active.json')) || [];
  const dboL = (await fromServer('dbo-data/active.json')) || []; // dbo-live-v1: daily-breakout bots
  // park-show (owner Dec 7 10:16 PM CT "Where are the 30 coins? I only see 15"): bots parked in the shared watch pool run no
  // thread, so their reading goes stale and the 15-minute filter hid them. They still hold a slot, so show them as parked.
  { const Fp = await fromServer('audit-data/funnel.json'); PARKED = new Map((Fp?.pool?.parked || []).map(p => [p.mint, p])); }
  const LIST = BOTS.concat(auto.map(x => ({key: 'auto-' + x.mint.slice(0, 8), mint: x.mint, name: x.symbol + ' (auto-added)', src: 'auto-data/' + x.mint.slice(0, 8) + '.json', page: '#', test: x.test})))
    .concat(bounce.map(x => ({key: 'bounce-' + x.key, name: x.symbol + ' (bounce watch)', src: 'bounce-data/' + x.key + '.json', mint: x.mint, page: '#', test: 'Rug-checked coin from the scan. Its bot runs while the price sits near a support line, bounce rule only.'})))
    .concat((Array.isArray(dboL) ? dboL : []).map(x => ({key: 'dbo-' + x.key, name: x.symbol + ' (daily breakout)', src: 'dbo-data/' + x.key + '.json', mint: x.mint, page: '#', test: 'Daily breakout signal: buys once at or under the daily close +10%, stop under support, break-even after +15%, sells all at +30%.'})));
  // Dec 3 review fix: one server reading of EVERYTHING in the wallet (all SOL + every coin, managed or not), and every
  // real-money trade ever made, including bots that were removed. Both are used below when available.
  const [data, snap, H, CTL] = await Promise.all([Promise.all(LIST.map(get)), fromServer('audit-data/wallet.json'), fromServer('audit-data/history.json'), fromServer('audit-data/control.json')]);
  showPause(CTL);
  // Review (Dec 3): say so when the live server isn't answering (usually a new version taking over) instead of going blank
  { const sw = $('switchBox'); if (sw) { sw.hidden = SRV_OK > 0; sw.textContent = 'The bots are switching over to a new version (or the server is not answering). Open trades keep their saved stops; figures below may be a few minutes old. This usually clears within a minute or two.'; } SRV_OK = 0; SRV_FAIL = 0; }
  { const h = await fromServer('audit-data/helius.json'); const el = $('heliusUse'); if (el) { el.hidden = !h; if (h) { const t = h.today || {}, hl = t.helius, pb = t.public; el.textContent = `Helius (free plan), our own count (estimate): ${Number(h.total).toLocaleString()} calls this month, on pace for about ${Number(h.projectedMonth || 0).toLocaleString()} of ${Number(h.freeLimit).toLocaleString()} free. The bots switch to the public servers at ${Number(h.cap).toLocaleString()}, so it never costs money.` + (hl ? ` Today Helius: ${hl.calls} calls, ${hl.limited} refused, avg ${hl.avgMs} ms.` : '') + (pb ? ` Public servers: ${pb.calls} calls, ${pb.limited} refused, avg ${pb.avgMs} ms.` : ''); } } }
  // Owner (Dec 5 7:33 AM CT): overall market bar at the top. Same breadth reading the bots use (share of the top coins up
  // this hour) and the confidence points it adds or takes away (15 at 50%+, 0 at 20% or less, penalty up to 15 under 40%).
  { const MHH = await fromServer('audit-data/market-hot-history.json'), HOTM = Array.isArray(MHH) && MHH.length && Date.now() - MHH[MHH.length - 1].at < 20 * 60e3, MH = HOTM ? MHH : await fromServer('audit-data/market-history.json'), el = $('mktBar'); // mkt-hot-v1: moving coins first
    if (el) { const m = Array.isArray(MH) && MH.length ? MH[MH.length - 1] : null; el.hidden = !m;
      if (m) { // mkt-612-v1 (owner Dec 10 8:17 PM CT "show it in the dashboard"): same blend the bots use: 40% day + 20% 12h + 20% 6h + 20% hour
        const avgH = hrs => { const v = MH.filter(x => x.at > m.at - hrs * 3.6e6 && x.up1h != null); return v.length >= hrs * 6 ? v.reduce((a, x) => a + x.up1h, 0) / v.length : null; };
        const r1 = m.up1h, r6 = avgH(6), r12 = avgH(12), r24 = avgH(24) ?? (MH.filter(x => x.at > m.at - 864e5 && x.up1h != null).length >= 100 ? avgH(16) : null);
        const prt = [[r24, 0.4], [r12, 0.2], [r6, 0.2], [r1, 0.2]].filter(([x]) => x != null), blend = r1 != null && r6 != null && r12 != null && r24 != null ? 0.4 * r24 + 0.2 * r12 + 0.2 * r6 + 0.2 * r1 : HOTM && prt.length ? prt.reduce((a, [x, k]) => a + x * k, 0) / prt.reduce((a, [, k]) => a + k, 0) : null, pc = v => v == null ? '–' : Math.round(v * 100) + '%';
        const b = blend ?? m.up1h ?? 0.3, known = m.up1h != null, pts = Math.round(15 * Math.min(1, Math.max(0, (b - 0.2) / 0.3))), pen = b < 0.4 ? Math.round((0.4 - b) / 0.4 * 15) : 0, net = pts - pen;
        const lvl = !known ? 'no reading (counted as weak)' : b >= 0.5 ? 'healthy' : b >= 0.4 ? 'mixed' : b >= 0.25 ? 'weak' : 'very weak';
        const hrAgo = MH.filter(x => x.at <= m.at - 3.6e6).pop(), trend = hrAgo && hrAgo.up1h != null && known ? (b > hrAgo.up1h + 0.05 ? ' · improving' : b < hrAgo.up1h - 0.05 ? ' · getting worse' : ' · flat') : '';
        const age = Math.round((Date.now() - m.at) / 60e3), bad = b < 0.4;
        el.style.background = bad ? 'rgba(200,60,40,.12)' : b < 0.5 ? 'rgba(220,160,0,.14)' : 'rgba(40,160,80,.12)';
        el.innerHTML = `<b>Market: ${lvl}</b> · ${known ? (blend != null ? 'score ' + pc(blend) + ' (day ' + pc(r24) + ' ×40%, 12h ' + pc(r12) + ' ×20%, 6h ' + pc(r6) + ' ×20%, this hour ' + pc(r1) + ' ×20% of ' + (HOTM ? 'moving coins (Jupiter hot lists)' : 'top coins') + ' up)' : Math.round(b * 100) + '% of ' + (m.n || 'top') + ' top coins up this hour') : ''}${m.med1h != null ? ' · typical coin ' + (m.med1h > 0 ? '+' : '') + m.med1h + '% (1h)' : ''}${trend}<br><span class="sub">${net < 15 ? `The market is costing every coin ${15 - net} confidence points vs a healthy market (it gives ${net >= 0 ? '+' : ''}${net} instead of +15; a buy needs 78+)` : 'The market gives every coin the full +15 confidence points'} · ${age} min ago</span>`;
        { /* day-read (owner Dec 8 "hourly isn't a good read of the day"): coins up over 24 h (screener) and the 24-h average of the hourly reading. Display only. */ const cs = (SCR?.coins || []).filter(c => c.breadth2 && Number.isFinite(c.ch24h)), up24 = cs.length ? Math.round(cs.filter(c => c.ch24h > 0).length / cs.length * 100) : null, w = MH.filter(x => x.at > m.at - 864e5 && x.up1h != null), dAvg = w.length ? Math.round(w.reduce((a, x) => a + x.up1h, 0) / w.length * 100) : null; if (up24 != null || dAvg != null) el.innerHTML += `<br><b>Today:</b> ${up24 != null ? up24 + '% of ' + cs.length + ' top coins up over 24 h' : ''}${up24 != null && dAvg != null ? ' · ' : ''}${dAvg != null ? 'hourly reading averaged ' + dAvg + '% over the last 24 h' : ''}`; } } } }
  { const b = await fromServer('audit-data/breaker.json'); const el = $('breakerBox'); if (el) { el.hidden = !b; if (b) { const age = Math.round((Date.now() - b.at) / 60e3); el.innerHTML = `<b>60% loss stop:</b> ${esc(b.status)} · wallet ${usd(b.current)} vs its highest in the last 24 hours ${usd(b.reference)} (down ${b.declinePct.toFixed(1)}%, trips at 60%) · last reading ${age} min ago${b.source && b.source !== 'whole-wallet reading' ? ' (' + esc(b.source) + ')' : ''}${age > 10 ? ' <b class="dn">(stale)</b>' : ''}. It only stops new buys; open trades keep their own stops.`; } } }
  const ALL = SUBTAB !== 'account'; // broker-v1: the full lists render when a sub-tab other than Assets is open // Dec 4: the full list renders only when opened (keeps the first load fast)
  if (ALL) loadFunnel(); loadHealth(); // fomo-off (owner Dec 7 10:20 PM CT): FOMO paper removed; its record is archived on the server
  { const wa = await fromServer('audit-data/wallet-alert.json'); const el = $('walletAlert'); if (el) { el.hidden = !(wa && wa.stale); if (wa && wa.stale) el.textContent = wa.text; } }
  SNAP = snap && Date.now() - snap.at < 30 * 60e3 ? snap : null;
  const bots = LIST.map((b, i) => ({...b, S: data[i]})).filter(b => b.S);
  // Owner (Dec 5 12:46 PM CT, Rings "105 at buy -> 108 now"): the demand/volume bonus can push the raw score past 100.
  // Show it on the 0-100 scale. Display only; buy size already uses the score without that bonus (sizeScore).
  for (const b of bots) { const S = b.S, cap = v => Number.isFinite(v) ? Math.min(100, v) : v;
    S.confidence = cap(S.confidence); if (S.pos?.thesis) S.pos.thesis.entryConf = cap(S.pos.thesis.entryConf); if (S.pos?.ctx) S.pos.ctx.conf = cap(S.pos.ctx.conf);
    if (Array.isArray(S.confTrail)) S.confTrail = S.confTrail.map(x => Array.isArray(x) ? [x[0], cap(x[1]), ...x.slice(2)] : x); }
  const live = bots.filter(b => b.S.mode === 'live');
  // shared wallet: newest SOL reading + every live open position
  // whole-wallet value measured in one go by whichever bot checked most recently (SOL + every coin held)
  const fresh = live.filter(b => b.S.walletTotalUsd != null).sort((a, b) => b.S.walletTotalAt - a.S.walletTotalAt)[0];
  // Dec 3 fix: the whole-wallet reading needs a Solana lookup that often gets refused, and then it showed SOL only
  // (about half the real value). Now: SOL cash (newest reading from any bot) + what every open trade is worth right now.
  const solFresh = live.filter(b => Number.isFinite(b.S.walletUsd)).sort((a, b) => (b.S.updated || 0) - (a.S.updated || 0))[0];
  const coinsUsd = live.reduce((a, b) => a + (b.S.pos && typeof b.S.pos === 'object' && b.S.pos.qty ? b.S.pos.qty * (b.S.price || b.S.pos.entry) : 0), 0);
  const wallet = SNAP ? SNAP.total : solFresh ? solFresh.S.walletUsd + coinsUsd : fresh ? fresh.S.walletTotalUsd : null;
  const hist = bots.filter(b => b.S.liveHistory).map(b => ({...b.S.liveHistory, name: b.name}));
  SALEBYSIG = {}; if (H && Array.isArray(H.trades)) for (const t of H.trades) if (t.sig) SALEBYSIG[t.sig] = t;
  const liveClosed = H && Array.isArray(H.trades) ? H.trades : live.flatMap(b => (b.S.closed || []).map(t => ({...t, coin: b.name}))).concat(hist.flatMap(h => h.closed.map(t => ({...t, coin: h.name}))));
  const livePnl = hist.reduce((a, h) => a + (h.totalPnl || 0), 0) + live.reduce((a, b) => a + (b.S.totalPnl || 0), 0) + live.reduce((a, b) => a + (b.S.pos ? (b.S.pos.value ?? b.S.pos.cost) - b.S.pos.cost : 0), 0);
  const newest = Math.max(0, ...live.map(b => b.S.updated || 0));
  $('status').innerHTML = (Date.now() - newest > 30 * 60e3 ? '<b>Bots seem stopped.</b> ' : '<b>Running.</b> ') + 'Last update ' + esc(ago(newest)) + '.';
  $('wallet').textContent = wallet != null ? usd(wallet) : '–';
  const nPos = live.filter(b => b.S.pos && b.S.pos.qty).length;
  const unm = SNAP ? SNAP.unmanaged || [] : [];
  $('pnl').innerHTML = wallet == null ? 'waiting for the first live reading'
    : SNAP ? `<span>Cash (SOL) <b>${usd(SNAP.solUsd)}</b></span><span>${nPos} open trade${nPos === 1 ? '' : 's'} <b>${usd(coinsUsd)}</b></span>${unm.length ? `<span class="dn">Not managed by a bot: <b>${unm.map(c => esc(c.name) + ' ' + usd(c.usd)).join(', ')}</b></span>` : ''}`
    : solFresh ? `<span>Cash (SOL) <b>${usd(solFresh.S.walletUsd)}</b></span><span>${nPos} open trade${nPos === 1 ? '' : 's'} <b>${usd(coinsUsd)}</b></span><span class="sub">Whole-wallet reading not available: coins no bot manages are missing</span>` : 'in the bot wallet';
  lastWallet = SNAP || solFresh ? wallet : null; lastCoins = SNAP ? SNAP.coinsUsd : coinsUsd;
  if (typeof loadMoney === 'function') loadMoney(); // so 'Where the money went' uses the same coin values as the total
  $('pnl').className = 'chg';
  // Dec 3: show the parts separately so they add up: closed trades (money already made/lost) + open trades (paper gain/loss now)
  const openPnl = live.reduce((a, b) => a + (b.S.pos ? (b.S.pos.value ?? b.S.pos.cost) - b.S.pos.cost : 0), 0), closedPnl = H ? H.pnl : livePnl - openPnl;
  $('livePnl').textContent = sgn(closedPnl); $('livePnl').className = closedPnl >= 0 ? 'up' : 'dn';
  $('openPnl').textContent = sgn(openPnl); $('openPnl').className = openPnl >= 0 ? 'up' : 'dn';
  $('nOpen').textContent = live.filter(b => b.S.pos).length;
  const nC = H ? H.n : liveClosed.length, nW = H ? H.wins : liveClosed.filter(t => t.pnl > 0).length;
  $('nClosed').textContent = nC;
  $('wr').textContent = nC ? Math.round(nW / nC * 100) + '%' : '–';
  lastLivePnl = closedPnl + openPnl; showProgress();
  $('addr').textContent = live.find(b => b.S.wallet)?.S.wallet || 'not live yet';
  // owner (Dec 3): current trades at the top
  const liveSorted = [...live].sort((a, b) => (b.S.pos ? 1 : 0) - (a.S.pos ? 1 : 0) || (b.S.pos?.at || 0) - (a.S.pos?.at || 0));
  // Owner (Dec 3): Robinhood-style. One compact row per trade/bot with the % move; tap the row for every detail.
  const held = liveSorted.filter(b => b.S.pos && typeof b.S.pos === 'object' && b.S.pos.cost);
  // Owner (Dec 4 10:16 PM CT): coins under $1M (and bots the server stopped) take no space. A coin with a trade always shows.
  const mcOfS = S => S?.info?.mcap ?? (S?.price && supplyOf(S) ? S.price * supplyOf(S) : null);
  for (const b of live) { const pk = b.mint && PARKED.get(b.mint); const old = Date.now() - (b.S.updated || 0) >= 15 * 60e3; if (!b.S.pos && old && pk) { b.S = {...b.S, updated: Date.now(), waiting: 'Parked: watched cheaply, wakes up when a setup forms' + (pk.signal ? ' (' + pk.signal + ')' : ''), blocked: null}; } else if (!b.S.pos && old && /^bounce-/.test(b.key) && !live.some(o => o !== b && o.mint === b.mint)) { b.S = {...b.S, updated: Date.now(), waiting: 'Has a slot, waiting for server memory to start its bot', blocked: null}; } }
  const shown = live.filter(b => (b.S.pos && b.S.pos.qty) || (Date.now() - (b.S.updated || 0) < 15 * 60e3 && (b.S.cfg?.dip || !(mcOfS(b.S) > 0 && mcOfS(b.S) < 5e5)))); // mc500-v1 (was 1e6); dip-v1: sub-$1M dip-rule coins are shown
  renderQuick(shown, held, H, wallet, liveClosed);
  if (!ALL) return; // everything below lives in "Show all tickers and details"
  // Owner (Dec 5 7:53 AM CT): the experimental trade card is the main display. The older card is folded under it.
  if ($('ticker')) { $('ticker').innerHTML = ''; $('ticker').hidden = true; }
  // Confidence v2 strip (ChatGPT #4/#17): every monitored coin, colored score, trend, trade type, status. Experimental, display only.
  if ($('strip')) { const L = [...shown].sort((a, b) => stripRank(a.S) - stripRank(b.S) || (b.S.confidence ?? -1) - (a.S.confidence ?? -1)); $('strip').innerHTML = L.map(chip).join(''); $('strip').hidden = !L.length; }
  // Rejected-buy results (record only). ChatGPT dashboard review (Dec 3 6 PM): compact summary first, full table folded,
  // full rule names, the two rug labels merged, and an estimated NET expectancy (winner +10%, loser -5%, else the 6-h move,
  // minus ~3% round-trip costs) instead of only win/loss counts.
  if ($('rejects')) {
    const label = r => { const w = String(r.why || r.cat || '');
      if (/^Rug check/i.test(w)) return 'Rug check (failed, or 2-min pause after a red flag)';
      // old hard rules that are now weighted (owner, Dec 3): keep them, but say they are history
      if (/Needs up on the hour/.test(w)) return 'Hourly trend not up (OLD hard rule, weighted since 5:38 PM)';
      if (/^Daily trend down/.test(w)) return 'Daily trend down (OLD hard rule, weighted since 1:55 PM)';
      if (/^Market is down.*Waiting/.test(w)) return 'Market down (OLD hard rule, weighted since 2:21 PM)';
      // owner reads this on a phone (Dec 4): one row per rule, not one per score or per coin age
      if (/^Market is down\. Confidence \d+/.test(w)) return 'Market is down: confidence under 70 after the market penalty';
      if (/^Coin is only /.test(w)) return 'Coin under 1 day old (needs 1 full day of data)';
      return w.replace(/\s*\(.*?\)/g, '').replace(/[-+]?\d[\d.,]*%/g, 'X%').replace(/\$[\d.,]+[KM]?/g, '$X').replace(/\. (Bounce rule|Needs|Waiting).*$/, '').replace(/:.*$/, '').replace(/\s+/g, ' ').trim().slice(0, 90) || r.cat; };
    const by = {}; let pending = 0;
    for (const b of live) for (const r of b.S.rejects || []) { if (!r.done) { pending++; continue; }
      const k = label(r), o = by[k] ||= {n: 0, win: 0, skip: 0, sum: 0, coins: new Set(), last: 0};
      o.n++; o.coins.add(b.name); o.last = Math.max(o.last, r.at); { const m = String(r.why || '').match(/^Market is down\. Confidence (\d+)|^Coin is only ([\d.]+) ?h old/); if (m) { const v = +(m[1] ?? m[2]); o.lo = Math.min(o.lo ?? v, v); o.hi = Math.max(o.hi ?? v, v); o.unit = m[1] ? 'confidence' : 'h old'; } }
      const mv = r.result === 'missed winner' ? 10 : r.result === 'good skip' ? -5 : Math.max(-5, Math.min(10, r.endPct ?? 0));
      o.sum += mv; r.result === 'missed winner' ? o.win++ : r.result === 'good skip' && o.skip++; }
    const rows = Object.entries(by).map(([k, o]) => ({k, ...o, gross: o.sum / o.n, net: o.sum / o.n - 3})).sort((a, b) => b.n - a.n);
    const N = rows.reduce((a, r) => a + r.n, 0), W = rows.reduce((a, r) => a + r.win, 0), Sk = rows.reduce((a, r) => a + r.skip, 0);
    const netAll = N ? rows.reduce((a, r) => a + r.sum, 0) / N - 3 : null, big = rows.filter(r => r.n >= 8 && r.coins.size >= 3), safety = /^(Rug|Liquidity|Coin age|Mint)/;
    const best = [...big].sort((a, b) => a.net - b.net)[0], worst = big.filter(r => !safety.test(r.k)).sort((a, b) => b.net - a.net)[0]; // safety rules are mandatory, never "questionable"
    const pc = v => (v >= 0 ? '+' : '') + v.toFixed(1) + '%', ago = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 90 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };
    if ($('rejSum')) $('rejSum').innerHTML = N ? `${N} settled, ${pending} pending · ${Sk} fell 5% first, ${W} hit +10% first · skipped buys average <b class="${netAll > 0 ? 'up' : 'dn'}">${pc(netAll)}</b> after costs` + (best ? `<br>Saving the most: ${esc(best.k)} (${pc(best.net)})` : '') + (worst && worst !== best ? `<br>Most questionable: ${esc(worst.k)} (${pc(worst.net)})` : '') : 'Tracking started, first results within a few hours.';
    $('rejects').innerHTML = rows.map(r => `<tr><td>${esc(r.k)}${r.lo != null ? ` <small>(${r.unit === 'confidence' ? 'scores ' + r.lo + '–' + r.hi : r.lo + '–' + r.hi + ' h old'})</small>` : ''}</td><td>${r.n}</td><td>${r.coins.size}</td><td>${Math.round(r.win / r.n * 100)}%</td><td>${pc(r.gross)}</td><td class="${r.net > 0 ? 'up' : 'dn'}">${pc(r.net)}</td><td>${ago(r.last)}</td></tr>`).join('');
  }
  { const inCoins = held.reduce((a, b) => a + (b.S.pos.value ?? b.S.pos.cost), 0); if ($('expo') && lastWallet) $('expo').textContent = Math.round(inCoins / lastWallet * 100) + '% in coins'; }
  $('positions').innerHTML = held.map(b => tickCard(b) + row('posold-' + b.key + '-' + b.S.pos.at, '<span class="sub">More details (older view)</span>', '', cardBody(b))).join('') || '<div class="empty">No open trades right now.</div>';
  // Owner (Dec 6 4:22 PM CT, DOOMSDAY): stopped bots (no reading in 15 min, e.g. under $1M) no longer show as "watching"
  const idle = liveSorted.filter(b => !held.includes(b) && shown.includes(b)).sort((a, b) => (b.S.confidence ?? -1) - (a.S.confidence ?? -1));
  $('nWatch').textContent = idle.length ? '(' + idle.length + ')' : '';
  $('bots').innerHTML = idle.map(botRow).join('') || '<div class="empty" style="padding:14px">No real-money bots running.</div>';
  $('testBots').innerHTML = bots.filter(b => b.S.mode !== 'live').map(card).join('') || '<div class="empty">No practice bots.</div>';
  const sups = {}; for (const b of bots) if (b.S.cfg?.coinName) sups[b.S.cfg.coinName] = supplyOf(b.S);
  const all = (H && Array.isArray(H.trades) ? H.trades.map(t => ({...t, sup: sups[t.coin]})) : live.flatMap(b => (b.S.closed || []).map(t => ({...t, coin: b.name, sup: supplyOf(b.S)}))).concat(hist.flatMap(h => h.closed.map(t => ({...t, coin: h.name}))))).sort((a, b) => b.at - a.at).slice(0, 100);
  $('trades').innerHTML = all.map(tradeRow).join('');
  if ($('wholeTrades')) { const PP = H && Array.isArray(H.positions) ? H.positions.filter(t => t.plan?.result && t.plan.expUsd != null && t.pnl != null) : [];
    const pe = PP.reduce((a, t) => a + t.plan.expUsd, 0), pa = PP.reduce((a, t) => a + t.pnl, 0), pb = PP.filter(t => t.pnl >= t.plan.expUsd).length;
    let el = $('planTotals'); if (!el) { el = document.createElement('div'); el.id = 'planTotals'; el.className = 'now review'; $('wholeTrades').parentNode.insertBefore(el, $('wholeTrades')); }
    el.innerHTML = PP.length ? `<b>Trade plans vs results</b> (${PP.length} trade${PP.length > 1 ? 's' : ''} since plans started Dec 9): expected ${sgn(pe)}, got <b class="${pa >= pe ? 'up' : 'dn'}">${sgn(pa)}</b>, ${pa >= pe ? 'BEAT' : 'MISSED'} expectation by ${usd(Math.abs(pa - pe))}. Beat it on ${pb} of ${PP.length}.` : '<b>Trade plans vs results:</b> no closed trade with a plan yet (plans start with the next buy).';
    if ($('wholeSub') && PP.length) $('wholeSub').textContent = 'Plans: expected ' + sgn(pe) + ', got ' + sgn(pa) + ' (' + (pa >= pe ? 'beat' : 'missed') + ', ' + pb + '/' + PP.length + ' beat)';
    const P = H && Array.isArray(H.positions) ? H.positions.slice(0, 50) : []; $('wholeTrades').innerHTML = P.map(t => posRowClosed({...t, sup: t.sup || sups[t.coin]})).join(''); $('wholeE').hidden = P.length > 0; }
  $('tradesE').hidden = all.length > 0;
}
// ---------- One-screen view (owner, Dec 4). DISPLAY ONLY: reads the bots' own state, changes nothing. ----------
// "Passes the buy checks" = the bot's own last decision found no blocking rule (S.waiting is 'Buying', or it is only
// waiting for cash, a selling bot, or the trade lock). Ranked by the funded V1 confidence. No new score.
const PASS_RE = /^(Buying|Waiting a moment|Waiting: )/, CASH_RE = /^(Cash on hand is reserved|Not enough cash)/; // Muse Add. 6 #6: cash-limited coins are listed apart, never in the top 5
function renderQuick(live, held, H, wallet, closed) {
  const dayStart = (() => { const ct = Date.now() - 6 * 3.6e6; return Math.floor(ct / 864e5) * 864e5 + 6 * 3.6e6; })(); // midnight CT (UTC-6)
  const openPnl = held.reduce((a, b) => a + ((b.S.pos.value ?? b.S.pos.cost) + (b.S.pos.outSoFar || 0) - (b.S.pos.capIn ?? b.S.pos.cost)), 0);
  const sells = (closed || []).filter(t => t.at >= dayStart), todayPnl = sells.reduce((a, t) => a + (t.pnl || 0), 0) + openPnl;
  const buys = ((H && Array.isArray(H.positions)) ? H.positions.filter(p => p.openedAt >= dayStart).length : 0) + held.filter(b => b.S.pos.at >= dayStart && !(H?.positions || []).some(p => Math.abs(p.openedAt - b.S.pos.at) < 120e3)).length;
  const risk = held.reduce((a, b) => a + (b.S.pos.value ?? b.S.pos.cost), 0);
  $('qWallet').textContent = wallet != null ? usd(wallet) : '–';
  $('qToday').textContent = sgn(todayPnl); $('qToday').className = todayPnl >= 0 ? 'up' : 'dn';
  $('qRisk').textContent = usd(risk) + (wallet ? ' (' + Math.round(risk / wallet * 100) + '%)' : '');
  $('qTrades').textContent = buys;
  { // broker-v1 (owner Dec 10 9:21 PM CT): broker-style account box
    const o = $('qOpen'); if (o) { const ci = held.reduce((a, b) => a + (b.S.pos.capIn ?? b.S.pos.cost), 0); o.textContent = held.length ? sgn(openPnl) + ' ' + (ci ? (openPnl >= 0 ? '+' : '−') + Math.abs(openPnl / ci * 100).toFixed(2) + '%' : '') : '0.00'; o.className = openPnl > 0 ? 'up' : openPnl < 0 ? 'dn' : ''; }
    if ($('qCash')) $('qCash').textContent = wallet != null ? usd(Math.max(0, wallet - risk)) : '–';
    if ($('qNPos')) $('qNPos').textContent = held.length;
    const rl = $('qRiskLvl'); if (rl) { const f = wallet ? risk / wallet : 0, br = false /* exposure only; the pause box shows any pause */; const [t, c] = br ? ['Paused', 'dn'] : f > 0.75 ? ['High', 'dn'] : f > 0.4 ? ['Medium', ''] : ['Safe', 'up']; rl.textContent = t; rl.className = c; rl.title = Math.round(f * 100) + '% of the wallet is in open trades'; }
    const qt = $('qToday'); if (qt && wallet) qt.textContent = sgn(todayPnl) + ' ' + (todayPnl >= 0 ? '+' : '−') + Math.abs(todayPnl / Math.max(1, wallet - todayPnl) * 100).toFixed(2) + '%'; }
  const fresh = b => Date.now() - (b.S.updated || 0) < 3 * 60e3;
  const byV1 = (a, b) => (b.S.confidence ?? -1) - (a.S.confidence ?? -1);
  // lossout-v1 (owner Dec 8 8:25 PM CT "we shouldn't see any on this list that we've lost from today"): coins with a losing
  // sale today (or in the last 6 h) can't buy and are left out of this panel.
  const lostRecent = b => { const at = b.S.lossLock?.at || 0; return at >= dayStart || Date.now() - at < 6 * 3.6e6; };
  const nLost = live.filter(b => !b.S.pos && fresh(b) && lostRecent(b)).length;
  live = live.filter(b => b.S.pos || !lostRecent(b));
  // hunt80 (owner Dec 10 1:38 PM CT "There shouldn't be any token ... on the hunt tab that doesn't have a confidence over 80"):
  // coins under 80 can't buy (min80-v1), so they are left out of this panel and the hunt board. The bots still watch them.
  const c80 = b => (b.S.confidence ?? -1) >= 75, n80under = live.filter(b => !b.S.pos && fresh(b) && !c80(b)).length;
  live = live.filter(b => b.S.pos || c80(b));
  const pass = live.filter(b => !b.S.pos && fresh(b) && PASS_RE.test(b.S.waiting || '')).sort(byV1).slice(0, 5);
  const cashOnly = live.filter(b => !b.S.pos && fresh(b) && CASH_RE.test(b.S.waiting || '')).sort(byV1);
  const watching = live.filter(b => !b.S.pos && fresh(b)).length + n80under;
  $('qBuyNote').textContent = '(' + pass.length + ' of ' + watching + ' watched coins pass every buy check' + (nLost ? '; ' + nLost + ' lost today, paused and hidden' : '') + ')';
  const cashNote = cashOnly.length ? `<div class="empty" style="padding:10px 14px">Blocked only by cash (not in the top 5): ${cashOnly.map(b => esc(b.name.replace(/ \((auto-added|bounce watch)\)$/, '')) + ' (V1 ' + (b.S.confidence ?? '–') + ')').join(', ')}</div>` : '';
  $('topBuy').innerHTML = pass.map(b => { const S = b.S, ch = S.info?.ch1h;
    return row('pass-' + b.key, `<b>${esc(b.name.replace(/ \((auto-added|bounce watch)\)$/, ''))}</b><span class="sub">${mcOnly(S, S.price)} · V1 ${S.confidence ?? '–'} · V3 ${S.v3?.score ?? '–'} · ${esc(S.waiting === 'Buying' ? 'passes all buy checks' : short(S.waiting, 60))}</span>`, `${pctPill(ch)}<span class="sub">1h</span>`, buyWhyMore(S)); }).join('')
    || (() => { // owner (Dec 5 12:11 AM CT): never a blank box. Show the 5 closest coins and what each is waiting on.
      const near = live.filter(b => !b.S.pos && fresh(b)).sort(byV1).slice(0, 5);
      if (!near.length) return `<div class="empty" style="padding:14px">${n80under ? 'No coin is at confidence 75+ right now. The bots keep watching ' + n80under + ' coins in the background and list them here once they reach 75 (buys need 78).' : 'No fresh coin readings yet (the bots may be restarting). This fills in within a few minutes.'}</div>`;
      return `<div class="empty" style="padding:10px 14px">No coin passes every buy check right now. Closest coins and what each is waiting on:</div>` + near.map(b => { const S = b.S;
        return row('near-' + b.key, `<b>${esc(b.name.replace(/ \((auto-added|bounce watch)\)$/, ''))}</b><span class="sub">${mcOnly(S, S.price)} · confidence ${S.confidence ?? '–'}${(S.confidence ?? 0) >= 78 ? ' (buy-ready)' : ' (on deck, needs 78)'} · waiting: ${esc(short(S.waiting || 'no reading yet', 80))} · tap for all reasons</span>`, '', buyWhyMore(S)); }).join(''); })();
  $('topBuy').innerHTML += cashNote;
  // Dec 4 (owner): recent sales, newest first. Whole positions (first buy + adds, every partial sale) when the trade history
  // has them, otherwise the bots' own sale records. Losses in red. Display only.
  // Dec 4 (owner: "down $15 today ... I don't see it"): the trade history file can lag the bots by an hour or more, so
  // sales newer than its last entry are added from the bots' own sale records. Partial sales count, like the Today total.
  { const HP = H && Array.isArray(H.positions) ? H.positions : [], hLast = HP.reduce((m, t) => Math.max(m, t.closedAt || 0), 0);
    const fc = t => { const f = feeOf(t); return f ? (f.buyOver || 0) + (f.buyFee || 0) + (f.sellUnder || 0) + (f.sellFee || 0) : null; };
    const P = [...HP.map(t => ({coin: t.coin, at: t.closedAt, pnl: t.pnl, cap: t.capIn, why: t.why, fee: fc(t)})),
      ...(closed || []).filter(t => t.at > hLast + 120e3).map(t => ({coin: t.coin, at: t.at, pnl: t.pnl, cap: t.cost, why: (t.partial ? 'part sale: ' : '') + (t.why || ''), fee: fc(t)}))];
    const S = P.filter(t => t.at).sort((a, b) => b.at - a.at).slice(0, 30), nm = c => esc(String(c || '').replace(/ \((auto-added|bounce watch)\)$/, ''));
    const today = S.filter(t => t.at >= dayStart), lossT = today.filter(t => !(t.pnl > 0)).length;
    const soldPnl = sells.reduce((a, t) => a + (t.pnl || 0), 0);
    if ($('salesNote')) $('salesNote').innerHTML = (S.length ? `Today: ${today.length} sold, <b class="${lossT ? 'dn' : 'up'}">${lossT} loss${lossT === 1 ? '' : 'es'}</b> · newest first` : 'No sales yet')
      + `<br>Today's total ${sgn(todayPnl)} = sales ${sgn(soldPnl)} + open trades ${sgn(openPnl)}`;
    if ($('qSales')) $('qSales').innerHTML = S.map(t => { const pct = t.pnl != null && t.cap ? t.pnl / t.cap * 100 : null, c = t.pnl == null ? '' : t.pnl > 0 ? 'up' : 'dn';
      return `<div class="row"><div style="display:flex;justify-content:space-between;gap:8px;padding:10px 14px"><div class="l"><b class="${c === 'dn' ? 'dn' : ''}">${nm(t.coin)}</b><span class="sub">${esc(when(t.at))} · ${esc(t.why || '')}${t.fee != null ? ' · costs $' + t.fee.toFixed(2) + ' (already taken out)' : ''}</span></div><div class="r" style="text-align:right"><b class="${c}">${t.pnl == null ? 'cost unknown' : sgn(t.pnl)}</b><span class="sub ${c}">${pct == null ? '' : (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%'}</span></div></div></div>`; }).join('')
      || '<div class="empty" style="padding:14px">No sales yet.</div>'; }
  // owner (Dec 5 12:51 PM CT): show how much money is in each open trade, plus a total line for all of them.
  const totIn = held.reduce((a, b) => a + (b.S.pos.capIn ?? b.S.pos.cost), 0), totNow = held.reduce((a, b) => a + (b.S.pos.value ?? b.S.pos.cost), 0), totOut = held.reduce((a, b) => a + (b.S.pos.outSoFar || 0), 0), totPnl = totNow + totOut - totIn;
  const totRow = held.length ? `<div class="row"><div style="display:flex;justify-content:space-between;gap:8px;padding:10px 14px"><div class="l"><b>${held.length > 1 ? 'All ' + held.length + ' open trades' : '1 open trade'} (total)</b><span class="sub money">${usd(totIn)} in → worth ${usd(totNow)} now${totOut ? ' + ' + usd(totOut) + ' already sold' : ''}</span></div><div class="r" style="text-align:right"><b class="${totPnl >= 0 ? 'up' : 'dn'}">${sgn(totPnl)}</b>${pctPill(totIn ? totPnl / totIn * 100 : 0)}</div></div></div>` : '';
  $('qPos').innerHTML = held.map(b => { const S = b.S, p = S.pos, capIn = p.capIn ?? p.cost, pnl = (p.value ?? p.cost) + (p.outSoFar || 0) - capIn, ch = capIn ? pnl / capIn * 100 : 0;
    const st = p.half ? 'third sold, rest trails 12%' : p.locked ? 'profit lock on' : p.stopFloor >= p.entry ? 'stop at break-even +1.5%' : p.stopFloor ? 'stop ' + ((p.stopFloor / p.entry - 1) * 100).toFixed(1) + '%' : 'stop –';
    // owner (Dec 5 7:36 AM CT): tap a position to open its full trade card right here (no scrolling to "Show all tickers")
    const k = 'qp-' + b.key + '-' + p.at, open = OPEN_POS.has(k) ? ' open' : '';
    const nm0 = b.name.replace(/ \((auto-added|bounce watch)\)$/, '');
    return `<details data-k="${esc(k)}"${open}><summary><div class="sym"><span class="dot">${esc(nm0.replace(/^\$/, '').slice(0, 1).toUpperCase())}</span><div style="min-width:0"><b>${esc(nm0)}</b><span class="nm">${mcOnly(S, S.price)} MC · ${esc(st)}${S.exitPending ? ' · SELLING' : ''}</span></div></div><div style="text-align:right"><b>${usd(p.value ?? p.cost)}</b><span class="nm" style="margin-left:auto">${usd(capIn)} in</span></div><div style="text-align:right" class="${pnl >= 0 ? 'up' : 'dn'}"><b>${sgn(pnl)}</b><span style="display:block;font-size:13px">${(ch >= 0 ? '+' : '') + ch.toFixed(2)}%</span></div></summary><div class="card">${tickCard(b)}</div></details>`; }).join('')
    || '<div class="empty" style="padding:14px">No open trades right now.</div>';
}
let SUBTAB = 'account'; // broker-v1 sub-tabs of the Real tab: account (Assets), hunt, trades, more
try { const v = localStorage.getItem('memebotSub'); if (v) SUBTAB = v; } catch (e) {}
function showSub(v, reload) { SUBTAB = v; try { localStorage.setItem('memebotSub', v); } catch (e) {}
  document.querySelectorAll('#realView > [data-sub]').forEach(el => { el.hidden = el.dataset.sub !== v; });
  document.querySelectorAll('#subtabs button').forEach(b => b.setAttribute('aria-pressed', b.dataset.sub === v)); if (reload) load(); }
document.addEventListener('click', e => { const b = e.target.closest && e.target.closest('#subtabs button'); if (b) showSub(b.dataset.sub, true); });
showSub(SUBTAB, false);
const OPEN_POS = new Set(); // keeps a tapped position open across the 1-minute refresh
document.addEventListener('toggle', e => { const k = e.target?.dataset?.k; if (k) { if (e.target.open) OPEN_POS.add(k); else OPEN_POS.delete(k); } }, true);
document.addEventListener('toggle', e => { if (e.target && e.target.id === 'allDetails' && e.target.open) load(); }, true);
// ---------- Buy pause (owner, Dec 3): one tap to stop all new buys; open trades keep their stops ----------
function showPause(c) {
  const box = $('pauseBox'); if (!box) return;
  if (c && c.paused) {
    if (box.dataset.state === 'busy') return;
    const mine = c.by === 'owner';
    box.innerHTML = `<div class="on"><b class="dn">Buying is PAUSED</b> since ${esc(when(c.at))}: ${esc(c.why)}.<br>No new buys or adds. Open trades keep their stop losses and can still sell.${mine ? '' : ' The 60% loss stop did this, so ask Claude to turn buying back on.'}</div>${mine ? '<button id="resumeBtn" type="button">Turn buying back on</button>' : ''}`;
    if (mine) $('resumeBtn').onclick = async e => {
      const b = e.currentTarget;
      if (!b.classList.contains('arm')) { b.classList.add('arm'); b.textContent = 'Tap again to turn buying back on'; setTimeout(() => { if (b.isConnected) { b.classList.remove('arm'); b.textContent = 'Turn buying back on'; } }, 6000); return; }
      box.dataset.state = 'busy'; b.disabled = true; b.textContent = 'Turning buying back on…';
      try { const r = await fetch(LIVESRV.replace('/state/', '/resume'), {method: 'POST', signal: AbortSignal.timeout(10000)}); const j = await r.json(); box.dataset.state = ''; showPause(r.ok ? j : c); if (!r.ok && $('resumeBtn')) $('resumeBtn').textContent = 'Could not reach the bots. Try again.'; }
      catch (err) { box.dataset.state = ''; b.disabled = false; b.classList.remove('arm'); b.textContent = 'Could not reach the bots. Try again.'; }
    };
    return;
  }
  if (box.dataset.state === 'busy') return;
  box.innerHTML = `<button id="pauseBtn" type="button">Pause all buying</button>`;
  $('pauseBtn').onclick = async e => {
    const b = e.currentTarget;
    if (!b.classList.contains('arm')) { b.classList.add('arm'); b.textContent = 'Tap again to pause all buying'; setTimeout(() => { if (b.isConnected) { b.classList.remove('arm'); b.textContent = 'Pause all buying'; } }, 6000); return; }
    box.dataset.state = 'busy'; b.disabled = true; b.textContent = 'Pausing…';
    try { const r = await fetch(LIVESRV.replace('/state/', '/pause'), {method: 'POST', signal: AbortSignal.timeout(10000)}); const j = await r.json(); box.dataset.state = ''; showPause(r.ok ? j : null); if (!r.ok && $('pauseBtn')) $('pauseBtn').textContent = 'Could not reach the bots. Try again.'; }
    catch (err) { box.dataset.state = ''; b.disabled = false; b.classList.remove('arm'); b.textContent = 'Could not reach the bots. Try again.'; }
  };
}
// ---------- Robinhood-style rows ----------
const OPEN = new Set(JSON.parse((() => { try { return localStorage.getItem('openRows') || '[]'; } catch (e) { return '[]'; } })()));
document.addEventListener('toggle', e => {
  const d = e.target; if (!d.dataset || !d.dataset.k) return;
  d.open ? OPEN.add(d.dataset.k) : OPEN.delete(d.dataset.k);
  try { localStorage.setItem('openRows', JSON.stringify([...OPEN].slice(-40))); } catch (e) {}
}, true);
const CHEV = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 10l4 4 4-4"/></svg>';
const pctPill = v => !Number.isFinite(v) ? '<span class="pct flat">–</span>' : `<span class="pct ${v > 0.05 ? 'up' : v < -0.05 ? 'dn' : 'flat'}">${v >= 0 ? '+' : ''}${v.toFixed(1)}%</span>`;
const mcOnly = (S, v) => { const s = supplyOf(S); return v && s ? kmc(v * s) + ' MC' : v ? px(v) : '–'; };
const short = (t, n = 60) => { t = String(t || ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
// Dec 10 (owner "I can't see the full message ... a drop down box"): tap a coin to see every reason it's waiting.
function buyWhyMore(S) {
  const pp = S.planPreview, L = [];
  L.push(`<div class="now"><b>Waiting on:</b> ${esc(S.waiting || 'no reading yet')}</div>`);
  if (S.blocked && S.blocked !== S.waiting) L.push(`<div class="now"><b>Also blocked by:</b> ${esc(S.blocked)}</div>`);
  if ((S.lessons2 || []).length) L.push(`<div class="now review"><b>Lessons from this coin's losses:</b> needs ${S.lessons2.map(l => esc(l.label)).join(' · ')}</div>`);
  if (S.tune?.minConf) L.push(`<div class="now review"><b>Tuned for this coin:</b> buys only at confidence ${S.tune.minConf}+</div>`);
  if (pp) L.push(`<div class="now"><b>Plan if it buys:</b> ${pp.entryMc ? kmc(pp.entryMc) + ' MC' : 'now'}${pp.planned ? ' (limit)' : ''} · goal +${pp.targetPct}% · stop −${pp.stopPct}% · ${pp.size ? usd(pp.size) + ' in · expected ' + sgn(pp.expUsd) : 'expected ' + pp.expPct + '%'} <span class="sub">(${esc(pp.expBasis)})</span></div>`);
  if (S.confWhy) L.push(`<div class="sub" style="padding:4px 0"><b>Confidence ${S.confidence ?? '–'}:</b> ${esc(S.confWhy)}</div>`);
  return L.join('');
}
const row = (k, l, r, more) => `<details class="row" data-k="${esc(k)}"${OPEN.has(k) ? ' open' : ''}><summary><div class="l">${l}</div><div class="r">${r}</div>${CHEV}</summary><div class="more">${more}</div></details>`;
const C2N = {scalp: 'SCALP', intraday: 'INTRADAY', day: 'DAY HOLD', swing: 'SWING'};
const c2col = (c2) => !c2 || c2.score == null || c2.status === 'DATA LOADING' ? 'c-n' : !c2.safe ? 'c-r' : c2.score >= 75 ? 'c-g' : c2.score >= 60 ? 'c-y' : c2.score >= 45 ? 'c-o' : 'c-r';
function c2arrow(S) { const t = (S.c2Trail || []).filter(x => x[2] === S.c2?.cls); if (t.length < 6) return ''; const d = t[t.length - 1][1] - t[t.length - 6][1]; return d >= 5 ? ' ↑' : d <= -5 ? ' ↓' : ' →'; }
// Owner (Dec 3 rotation): the top strip shows the REAL buy confidence (the number that decides a buy, needs 70+) in the
// owner's bands: PRIME 95+ bright green, STRONG 85-94 green, DEVELOPING 70-84 yellow, WEAK 50-69 orange, POOR under 50 red,
// gray when the reading is stale. Open trades show their % move. The experimental v2 score is in each coin's details.
const bandOf = (c, stale) => stale || c == null || !Number.isFinite(c) ? ['STALE', 'c-n'] : c >= 95 ? ['PRIME', 'c-pg'] : c >= 85 ? ['STRONG', 'c-g'] : c >= 70 ? ['DEVELOPING', 'c-y'] : c >= 50 ? ['WEAK', 'c-o'] : ['POOR', 'c-r'];
const stripRank = S => S.pos ? 0 : (S.confidence ?? -1) >= 70 ? 1 : 2;
function chip(b) {
  const S = b.S, stale = Date.now() - (S.updated || 0) > 3 * 60e3;
  if (S.pos) { const mv = S.price && S.pos.entry ? (S.price / S.pos.entry - 1) * 100 : null;
    return `<div class="chip"><span class="dotc ${stale ? 'c-n' : mv >= 0 ? 'c-g' : 'c-r'}"></span><b>${esc(b.name)}</b> ${mv == null ? '' : (mv >= 0 ? '+' : '') + mv.toFixed(1) + '%'}<br><span class="s">HOLDING${stale ? ' · stale' : ''}</span></div>`; }
  const [bn, cl] = bandOf(S.confidence, stale);
  return `<div class="chip"><span class="dotc ${cl}"></span><b>${esc(b.name)}</b> ${Number.isFinite(S.confidence) && !stale ? S.confidence : '–'}<br><span class="s">${bn}</span>${S.waiting && S.waiting !== 'Buying' ? `<br><span class="s">${esc(short(S.waiting.split(/[(.:]/)[0], 34))}</span>` : ''}</div>`;
}
// ---------- Ticker (Dec 3 timeframe assignment): one swipeable card per open trade ----------
const TFN = {scalp: 'Scalp', intraday: 'Intraday', day: 'Day hold', swing: 'Swing'};
const dur = ms => ms < 3.6e6 ? Math.round(ms / 60e3) + ' min' : ms < 864e5 ? (ms / 3.6e6).toFixed(1) + ' h' : (ms / 864e5).toFixed(1) + ' days';
// Dec 6 (owner, JOB): a trade re-found in the wallet after a restart keeps its real cost but its stop counts from the price
// when it was found; show the REAL average buy price (cost / coins) so "bought" matches the money in.
// Dec 6 (owner, STONK): with $10 step adds the first-buy price alone made "bought → now" disagree with the P&L, so show
// the AVERAGE buy price over the first buy and every add (money in / coins bought).
const addsWithQty = p => (p.addLog || []).filter(a => a.qty > 0 && a.cost > 0);
const avgBuyPx = p => { const A = addsWithQty(p); if (!A.length) return null; const e0 = p.e0 || p.entry, ac = A.reduce((s, a) => s + a.cost, 0), first = (p.capIn ?? p.cost) - ac;
  return first > 0 && e0 > 0 ? (first + ac) / (first / e0 + A.reduce((s, a) => s + a.qty, 0)) : null; };
const buyPx = p => p.adopted && !p.costUnknown && p.qty > 0 ? (p.capIn ?? p.cost) / p.qty : avgBuyPx(p) ?? p.entry;
function tickCard(b) {
  const S = b.S, p = S.pos, th = p.thesis || null, tf = S.tfConf || null, v = p.value ?? p.cost;
  const capIn = p.capIn ?? p.cost, out = p.outSoFar || 0, pnl = v + out - capIn, ch = capIn ? pnl / capIn * 100 : 0;
  const ct = S.confTrail || [], c0 = ct.length > 1 ? ct[Math.max(0, ct.length - 7)][1] : null, cn = S.confidence;
  const trend = c0 == null || cn == null ? '' : cn > c0 + 4 ? ' ↑' : cn < c0 - 4 ? ' ↓' : ' →';
  const adds = (p.addLog || []), first = capIn - adds.reduce((a, x) => a + (x.cost || 0), 0);
  const stopPct = p.stopFloor ? (p.stopFloor / p.entry - 1) * 100 : null;
  const prot = p.mom ? (p.stopFloor >= p.entry ? 'Momentum: stop locked at +' + ((p.stopFloor / p.entry - 1) * 100).toFixed(1) + '% (profit floor +3% at +10%; keep-half from +10% (sells at half of the best gain); 20% trailing stop once +20%)' : 'Momentum: +3% profit floor at +10%, keep-half from +10% (sells at half of the best gain), 20% trailing stop once +20%') : p.half ? 'Third sold, rest trails 12%' : p.locked ? 'Half-gain lock ON (keeps half the best gain)' : p.t4trail != null ? 'ON: never sells under the +3% profit floor and trails ' + p.t4trail + '% under the best price' : p.stopFloor >= p.entry ? 'Stop locks +' + ((p.stopFloor / p.entry - 1) * 100).toFixed(1) + '%' : 'Not yet: at +4% the stop moves up to a +3% profit floor and trails the best price (best so far ' + ((p.peak / p.entry - 1) * 100).toFixed(1) + '%). Keep-half from +10%. Gain-sales need $1+ after fees';
  const e0 = p.e0 || p.entry, nextAdd = e0 * (1 + 0.05 * ((p.stepN || 0) + 1));
  const dec = S.exitPending ? 'SELLING: ' + S.exitPending.why : 'HOLD. Next $10 add at ' + mcOnly(S, nextAdd) + ' (+' + Math.round((nextAdd / e0 - 1) * 100) + '% over the first buy), with its own 8% trailing stop, while confidence stays within 5 points of the buy.';
  const warn = p.confCrash ? `<div class="dec dn">Warning (not selling on it): ${esc(TFN[p.confCrash.cls] || p.confCrash.cls)} confidence fell ${p.confCrash.from} → ${p.confCrash.to}</div>` : '';
  return `<div class="tk"><div class="h"><b>${esc(b.name)}</b>${pctPill(ch)}</div>
<div class="g"><span>Type</span><div>${th ? esc(TFN[th.cls] || th.cls) : p.adopted ? '<span class="sub">re-found in the wallet after a restart (' + esc(when(p.at)) + '): real cost kept, bought at ' + mcOnly(S, buyPx(p)) + '; its stop counts from ' + mcOnly(S, p.entry) + ', the price when it was found</span>' : '<span class="sub">not recorded (bought before Dec 3, 1:30 PM)</span>'}</div>
<span>Hold</span><div>${esc(dur(Date.now() - p.at))}${th ? ' of ' + esc(th.expectedHold) + ' planned' : ''}</div>${p.recheck ? `<span>Re-check</span><div>${esc(when(p.recheck.at))}: <b class="${p.recheck.verdict === 'weakening' ? 'dn' : 'up'}">${esc(p.recheck.verdict)}</b> (${esc(p.recheck.why)}). Recommended: ${esc(p.recheck.action)}. Note only, nothing changed.</div>` : `<span>Re-check</span><div class="sub">not yet: first note ${esc(({scalp: '5 min', intraday: '30 min', day: '6 h', swing: '1 day'})[th?.cls] || '30 min')} after the buy, then every hour (notes only)</div>`}${p.keepHalfLine ? `<span>Keep-half</span><div>sells if it falls back to +${p.keepHalfLine}% (half of its best gain)</div>` : ''}
<span>Average buy</span><div><b>${mc(S, buyPx(p))}</b></div>
<span>Now</span><div><b class="${S.price >= buyPx(p) ? 'up' : 'dn'}">${mc(S, S.price)}</b>${S.price && buyPx(p) ? ' ' + ((S.price / buyPx(p) - 1) * 100 >= 0 ? '+' : '') + ((S.price / buyPx(p) - 1) * 100).toFixed(1) + '%' : ''}</div>
<span>Confidence</span><div>${th?.entryConf ?? p.ctx?.conf ?? '–'} at buy → ${cn ?? '–'} now${trend}</div>
<span>Money in</span><div>${usd(first)} first${adds.length ? ' at ' + mcOnly(S, p.e0 || p.entry) + ' + ' + adds.map(x => usd(x.cost) + (x.entry ? ' at ' + mcOnly(S, x.entry) : '')).join(' + ') + ' added (average ' + mcOnly(S, buyPx(p)) + ')' : ''}${p.rulesVersion && p.rulesVersion < '2026-12-05e' && !(adds.length) ? ' · first buy max $20; adds $10 at every +5%, no coin max' : ' · adds $10 at every +5%, no coin max'}</div>
<span>Whole trade</span><div><b class="${pnl >= 0 ? 'up' : 'dn'}">${sgn(pnl)}</b>${out ? ' (incl. ' + usd(out) + ' already sold)' : ''} <span class="sub">at the market price, before selling costs</span></div>${S.ready?.kind === 'sell' && S.ready.ok && S.ready.quoteUsd > 0 ? `<span>If sold now</span><div>Jupiter would pay ${usd(S.ready.quoteUsd)} → <b class="${S.ready.quoteUsd + out - capIn >= 0 ? 'up' : 'dn'}">${sgn(S.ready.quoteUsd + out - capIn)}</b> <span class="sub">(about ${usd(Math.max(0, v - S.ready.quoteUsd))} lost to the swap; quote ${esc(ago(S.ready.at || S.updated))})</span></div>` : ''}${p.seen && p.qtyBuy ? `<span>Buy cost</span><div>${usd(Math.max(0, p.capIn0 - p.qtyBuy * p.seen - (p.buyFeeUsd || 0)))} over the market price${p.buyFeeUsd != null ? ' + ' + usd(p.buyFeeUsd) + ' network fee' : ''}${p.rentUsd > 0 ? ' <span class="sub">(+ ' + usd(p.rentUsd) + ' refundable coin-account deposit, not counted)</span>' : ''}</div>` : ''}
<span>Stop</span><div>${false && p.wkStop && !(p.stopFloor >= p.entry) ? mc(S, p.wkStop.level) + ' (' + ((p.wkStop.level / p.entry - 1) * 100).toFixed(0) + '%: ' + (p.wkStop.byLow ? '7-day low' : '−30% limit') + '; holds through ordinary dips)' : p.stopFloor ? mc(S, p.stopFloor) + ' (' + (stopPct >= 0 ? '+' : '') + stopPct.toFixed(1) + '%)' : '–'}</div>
<span>Protection</span><div>${esc(prot)}</div>${p.swStop ? `<span>Stop rule</span><div>${p.swStop.widenedFrom != null ? '−18%: widened from −' + p.swStop.widenedFrom + '% on your request (Dec 9 11:10 PM)' : '−' + p.swStop.pct + '%: hourly swing ' + p.swStop.swing + '% + 3 points, never tighter than −' + (p.swStop.min || 12) + '% and never past −' + (p.swStop.ceil || 18) + '%'}</div>` : p.vp ? `<span>Sized to</span><div>${esc(TFN[p.vp.cls] || p.vp.cls)} swing ${p.vp.range}%/bar: stop −${p.vp.stopPct}%</div>` : ''}${p.stage?.next?.length ? `<span>Staged</span><div>${p.stage.next.length} more stage${p.stage.next.length > 1 ? 's' : ''} of ${usd(p.stage.max)} plan</div>` : ''}</div>
${p.plan ? `<div class="now review"><b>Trade plan</b> (written at the buy, notes only): ${esc(p.plan.text)}</div>` : ''}${coinReviews(S)}<div class="dec">${esc(dec)}</div>${warn}</div>`;
}
// Dec 9 (owner): loss reviews/lessons and winner follow-ups shown on the top card too (were only in the older view).
function coinReviews(S) {
  const L = [];
  if ((S.lessons2 || []).length) L.push(`<div class="now review"><b>Lessons from this coin's losses</b> (the bot checks these before every buy): next buy needs ${S.lessons2.map(l => esc(l.label)).join(' · ')}. Each ends after 2 winning sales.</div>`);
  if (S.tune && (S.tune.stopPct || S.tune.tp1 || S.tune.minConf)) L.push(`<div class="now review"><b>Custom settings for this coin</b> (learned from its losses): ${[S.tune.stopPct && 'stop −' + S.tune.stopPct + '%', S.tune.tp1 && 'first sale at +' + S.tune.tp1 + '%', S.tune.minConf && 'buys only at confidence ' + S.tune.minConf + '+'].filter(Boolean).join(' · ')}${(S.tune.notes || []).length ? '<br><span class="note" style="margin:0">' + S.tune.notes.slice(0, 4).map(esc).join('<br>') + '</span>' : ''}</div>`);
  if (S.reviewStats) L.push(`<div class="now review"><b>Loss reviews for this coin:</b> ${S.reviewStats.losses} checked · selling was right ${S.reviewStats.sellWasRight} · a wider stop would have won ${S.reviewStats.widerStopWouldWin} · needed a better entry ${S.reviewStats.betterEntry}${S.suggestion ? '<br><b>Suggestion:</b> ' + esc(S.suggestion) : ''}</div>`);
  const W = (S.winReviews || []).slice(-3).reverse();
  if (W.length) L.push(`<div class="now review"><b>Winner reviews</b> (notes only, settings unchanged):<br>${W.map(r => {
    if (!r.done) return esc(when(r.at)) + ': sold at ' + ((r.exit / r.entry - 1) * 100).toFixed(1) + '%, follow-up after ' + r.hours + ' h';
    const R = r.result || {}, more = R.laterHighPct >= 10 ? ' More profit: it ran +' + R.laterHighPct + '% past our sale, so holding longer or a wider trail would have paid.' : R.capturedOfBest != null && R.capturedOfBest < 50 ? ' More profit: we kept only ' + R.capturedOfBest + '% of the best gain, so an earlier sale near the top would have paid.' : ' Little left on the table.';
    return esc(when(r.at)) + ': ' + esc(r.text || '') + (R.capturedOfBest != null ? ' Kept ' + R.capturedOfBest + '% of the best gain.' : '') + esc(more);
  }).join('<br>')}</div>`);
  return L.join('');
}
function posRow(b) {
  const S = b.S, p = S.pos, v = p.value ?? p.cost, ch = (v / p.cost - 1) * 100;
  return row('pos-' + b.key + '-' + p.at, `<b>${esc(b.name)}</b><span class="sub">${mcOnly(S, S.price)} · bought ${esc(ago(p.at))}</span>`,
    `<b>${usd(v)}</b>${pctPill(ch)}`, cardBody(b));
}
function botRow(b) {
  const S = b.S, ch = S.info?.ch24h;
  const c = Number.isFinite(S.confidence) ? 'confidence ' + S.confidence : '';
  return row('bot-' + b.key, `<b><span class="dot${Date.now() - (S.updated || 0) > 10 * 60e3 ? ' off' : ''}"></span>${esc(b.name)}</b><span class="sub">${mcOnly(S, S.price)}${c ? ' · ' + c : ''} · ${esc(short(S.waiting, 48))}</span>`,
    `${pctPill(ch)}<span class="sub">24h</span>`, cardBody(b));
}
// fees-v1 (owner Dec 7 "show the fees on the trades"): what each trade lost to the swaps and network fees.
// New trades carry t.fees from the bot; older sales are worked out from the fill vs the sale (trigger) price.
let SALEBYSIG = {};
function feeOf(t) {
  const f = t.fees ? {...t.fees} : {}, s = t.sig ? SALEBYSIG[t.sig] : null, src = t.fill && t.exit ? t : s;
  if (f.sellUnder == null && src && src.fill > 0 && src.exit > 0 && src.out > 0) { f.sellUnder = src.out / src.fill * src.exit - src.out; f.sellFee = 0; f.est = true; }
  return f.sellUnder == null && f.buyOver == null ? null : f;
}
function feeRow(t) {
  const f = feeOf(t); if (!f) return '<div><span>Costs</span><span class="sub">not recorded for this trade</span></div>';
  const m = v => v > 0 && v < 0.005 ? 'under $0.01' : (v < 0 ? '−' : '') + '$' + Math.abs(v).toFixed(2), parts = [];
  if (f.buyOver != null || f.buyFee != null) parts.push(`buy: ${f.buyOver != null ? m(f.buyOver) + ' over the market price' : 'price cost not recorded'}${f.buyFee != null ? ' + ' + m(f.buyFee) + ' network fee' : ''}`);
  else parts.push('buy: not recorded (bought before Dec 7, 9:30 AM)');
  if (f.sellUnder != null) parts.push(`sell: ${m(f.sellUnder)} under the sale price${f.sellFee ? ' + ' + m(f.sellFee) + ' network fee' : f.est ? ' (incl. network fee)' : ''}`);
  const tot = (f.buyOver || 0) + (f.buyFee || 0) + (f.sellUnder || 0) + (f.sellFee || 0);
  return `<div><span>Costs</span>${esc(parts.join(' · '))} · <b>total ${m(tot)}</b>${f.rent > 0 ? ` <span class="sub">(plus a ${m(f.rent)} coin-account deposit you get back; not counted)</span>` : ''}<span class="sub"> Already taken out of the result.</span></div>`;
}
// Whole trades (review G/H, Dec 3): first buy + adds + every partial sell counted as ONE trade, with how much of its
// best moment it kept.
function posRowClosed(t) {
  const pnl = t.pnl, ch = t.capIn && pnl != null ? pnl / t.capIn * 100 : NaN, cls = pnl == null ? '' : pnl >= 0 ? 'up' : 'dn';
  const kept = t.captured != null && t.maxProfit > 0 ? Math.round(t.captured * 100) + '%' : '–';
  const pxMc = v => !v ? '–' : t.sup ? `${kmc(v * t.sup)} MC <span class="sub">(${px(v)})</span>` : px(v);
  const exitAvg = t.exit || (t.entry && t.capIn && t.totalOut != null ? t.entry * t.totalOut / t.capIn : null); // average sell price (entry = average buy price)
  const more = `<div class="kv"><div><span>Bought</span>${esc(when(t.openedAt))}</div><div><span>Closed</span>${esc(when(t.closedAt))}</div><div><span>Entry</span>${pxMc(t.entry)}</div><div><span>${t.exit ? 'Exit' : 'Exit (average)'}</span>${pxMc(exitAvg)}</div><div><span>Put in (incl. adds)</span>${usd(t.capIn)}${t.adds?.length ? ` <span class="sub">(${t.adds.length} add${t.adds.length > 1 ? 's' : ''})</span>` : ''}</div><div><span>Got back (all sells)</span>${usd(t.totalOut)}${t.partials?.length ? ` <span class="sub">(${t.partials.length + 1} sells)</span>` : ''}</div><div><span>Result</span><b class="${cls}">${pnl == null ? 'cost unknown' : sgn(pnl)}</b></div>${feeRow(t)}<div><span>Best point</span>${t.maxProfit != null ? sgn(t.maxProfit) + (t.mfePct != null ? ' (' + t.mfePct.toFixed(1) + '%)' : '') : '–'}</div><div><span>Worst point</span>${t.minProfit != null ? sgn(t.minProfit) + (t.maePct != null ? ' (' + t.maePct.toFixed(1) + '%)' : '') : '–'}</div><div><span>Kept of the best</span>${kept}</div><div><span>Given back</span>${t.givenBack != null ? usd(t.givenBack) : '–'}</div>${t.held ? `<div><span>Held</span>${t.held < 3.6e6 ? Math.round(t.held / 60e3) + ' min' : (t.held / 3.6e6).toFixed(1) + ' h'}</div>` : ''}</div><div class="now"><b>Last sell:</b> ${esc(t.why || '')}${t.rules ? ` <span class="sub">(rules ${esc(t.rules)})</span>` : ''}</div>`;
  const plan = t.plan?.result ? `<div class="now review"><b>Plan: ${esc(t.plan.result.verdict.toUpperCase())}</b>. ${esc(t.plan.result.text)}<br><span class="sub">Plan was: ${esc(t.plan.text)}</span></div>` : '';
  return row('p-' + t.closedAt + '-' + t.coin, `<b>${esc(t.coin)}</b><span class="sub">${esc(when(t.closedAt))} · kept ${kept} of best${t.plan?.result ? ' · plan ' + esc(t.plan.result.verdict) : ''}</span>`,
    `<b class="${cls}">${pnl == null ? '?' : sgn(pnl)}</b>${pctPill(ch)}`, plan + more);
}
function tradeRow(t) {
  if (t.pnl == null) t = {...t, pnl: NaN};
  const ch = t.cost ? t.pnl / t.cost * 100 : NaN;
  const mcs = t.sup && t.entry ? kmc(t.entry * t.sup) + ' → ' + kmc(t.exit * t.sup) + ' MC' : '';
  const more = `<div class="kv"><div><span>Sold</span>${esc(when(t.at))}</div><div><span>Put in</span>${usd(t.cost)}</div><div><span>Got back</span>${usd(t.out)}</div><div><span>Result</span><b class="${t.pnl >= 0 ? 'up' : 'dn'}">${sgn(t.pnl)}</b></div>${feeRow(t)}${mcs ? `<div><span>Bought → sold</span>${mcs}</div>` : ''}${t.high && t.sup ? `<div><span>Highest while held</span>${kmc(t.high * t.sup)} MC</div>` : ''}${t.held ? `<div><span>Held</span>${Math.round(t.held / 60e3)} min</div>` : ''}${t.timing?.totalMs ? `<div><span>Sell took</span>${(t.timing.totalMs / 1000).toFixed(1)} s${t.timing.rateLimited ? ` <span class="sub">(${t.timing.rateLimited} refusals)</span>` : ''}</div>` : ''}${t.slipVsTriggerPct != null ? `<div><span>Fill vs trigger price</span>${t.slipVsTriggerPct.toFixed(1)}%</div>` : ''}</div><div class="now"><b>Why it sold:</b> ${esc(t.why)}</div>${t.review ? `<div class="now review"><b>Loss review:</b> ${esc(t.review)}</div>` : ''}${t.sig ? `<div class="now"><a href="https://solscan.io/tx/${esc(t.sig)}" target="_blank" rel="noopener">See it on Solscan</a></div>` : ''}`;
  return row('t-' + t.at + '-' + t.coin, `<b>${esc(t.coin)}</b><span class="sub">${esc(when(t.at))} · ${esc(short(t.why, 40))}</span>`,
    `<b class="${t.pnl >= 0 ? 'up' : 'dn'}">${sgn(t.pnl)}</b>${pctPill(ch)}`, more);
}
// Plain-English "when it buys / sells" note for each dip bot
function plain(b, S) {
  const c = S.cfg || {};
  if (S.mode === 'live') return `<div class="now"><b>When it buys:</b> confidence 78+ (the market, down-day and trend are weighted into it), a clean rug check, a coin worth $1M+ that is at least 1 day old, not chasing (its own rise this hour, minus the market's, under 0.6x its normal swing), not 25%+ over its 6-hour low, and no re-buy after a loss until that loss's lesson has changed the coin's rules. First buy = 35% of the whole account at confidence 75+, 20% at 70–74 (momentum buys too), no dollar cap.<br><b>Adding:</b> $10 more at every +5% over the first buy (+15%, +30%, +45%…), each add with its own 20% trailing stop, no coin max.<br><b>When it sells:</b> trades bought since 9:21 AM CT Dec 5 hold through ordinary dips and sell only if the price breaks the coin's 7-day low or −30%, whichever comes first; older trades keep a stop at the normal hourly swing + 3 points (max −18%, NIO −20%). A loss-sale also needs the trade 15+ min old and down 25% of the money in ($1 to $5). Profit sales wait until the trade has been up $1; then a third sells at +15% (a $10 Jupiter limit sell when the trade is $10+) and the rest trails 12% under its high. Momentum trades: break-even at +10%, keep 40% of the best gain once +15%, 20% trailing stop once +20%. Danger signs (freeze/mint authority, dev selling, crash) sell at once; softer rug warnings must last 10 min.</div>`;
  if (c.pullbackPct) return `<div class="now"><b>When it buys:</b> ${esc(`On a small pullback: ${c.pullbackPct}-${c.maxPullbackPct ?? 35}% under its high of the last hour, once it bounces ${c.bouncePct ?? 2}% off the low` + (c.rugGuard ? ', and only if the rug check is clean.' : '.'))}<br><b>When it sells:</b> ${esc(`Sells half at +${c.partialTpPct}%. The rest rides with a stop at break-even that follows ${c.runTrailPct ?? 15}% under the highest price. Before that, the stop is −${c.stopLossPct}%. Sells right away on rug warning signs.`)}</div>`;
  if (!c.dipFromHighPct) return '';
  const buy = `Buys when the price drops ${c.dipFromHighPct}% under its highest price of the last 24 hours` + (c.requireUptrend1h ? ' and the 1-hour chart is turning back up' : '') + (c.require24hUp ? ', only while it is higher than 24 hours ago' : '') + (c.rugGuard ? ', and only if the rug check is clean' : '') + '.' + (S.buyAt ? ` Right now that is about ${S.buyAt && supplyOf(S) ? kmc(S.buyAt * supplyOf(S)) + ' market cap (' + px(S.buyAt) + ')' : px(S.buyAt)}.` : '');
  const sell = `Sells at +${c.takeProfitPct}% profit${c.tpAtSwingHigh ? ' (or sooner at the last 1-hour high, if that comes first)' : ''}, or cuts the loss at −${c.stopLossPct}%.` + (c.rugGuard ? ' Sells right away on rug warning signs (liquidity pulled, dev selling, big sell-off).' : '') + (c.rearmPct ? ` After a stop it waits for a ${c.rearmPct}% bounce before buying again.` : '');
  return `<div class="now"><b>When it buys:</b> ${esc(buy)}<br><b>When it sells:</b> ${esc(sell)}</div>`;
}
function card(b) { return `<section class="panel bot">${cardBody(b, true)}</section>`; }
function cardBody(b, withTitle) {
    const S = b.S, c = S.cfg || {}, p = S.pos, isLive = S.mode === 'live';
    let posHtml = '<div class="now">No open position.</div>';
    if (b.key === 'scalper') posHtml = '<div class="now">' + (S.pos?.length || 0) + ' open practice positions.</div>';
    else if (p) {
      const v = p.value ?? p.cost, trailing = c.trailStartPct && p.peak / p.entry - 1 >= c.trailStartPct / 100, stop = trailing ? p.peak * (1 - c.trailPct / 100) : c.stopLossPct ? p.entry * (1 - c.stopLossPct / 100) : null, tp = p.tp ? p.tp : c.takeProfitPct ? p.entry * (1 + c.takeProfitPct / 100) : null;
      posHtml = `<div class="kv"><div><span>Paid</span>${usd(p.cost)}</div><div><span>Worth now</span><b class="${v>=p.cost?'up':'dn'}">${usd(v)} (${sgn(v-p.cost)})</b></div><div><span>Bought at</span>${mc(S, p.entry)}</div><div><span>Sells at (take profit)</span>${mc(S, tp)}</div><div><span>${trailing ? 'Rising stop' : 'Stop'}</span>${mc(S, stop)}</div></div>`;
      if (p.adopted) { const adV = p.qty * p.entry, sa = v - adV; posHtml += `<div class="kv"><div><span>Since the original buy</span><b class="${v>=p.cost?'up':'dn'}">${sgn(v - p.cost)} (${((v / p.cost - 1) * 100).toFixed(1)}%)</b></div><div><span>Since the bot took it over</span><b class="${sa>=0?'up':'dn'}">${sgn(sa)} (${((v / adV - 1) * 100).toFixed(1)}%)</b></div><div><span>Taken over at</span>${mc(S, p.entry)} (${usd(adV)})</div></div><div class="now">Found in the wallet with no trade record, now managed. Cost: ${esc(p.costSource || 'unknown')}. Stop and targets count from the price when it was taken over.</div>`; }
      if (p.rules === 2) {
        const tp1 = p.vp?.tp1 ?? 15, third = !p.half ? p.entry * (1 + tp1 / 100) : null, be = p.stopFloor >= p.entry;
        posHtml = `<div class="kv"><div><span>Paid</span>${usd(p.cost)}</div><div><span>Worth now</span><b class="${v>=p.cost?'up':'dn'}">${usd(v)} (${sgn(v-p.cost)})</b></div><div><span>Bought at</span>${mc(S, p.entry)}</div><div><span>Highest so far</span>${mc(S, p.peak)}</div>${third ? `<div><span>Sells a third at (+${tp1}%)</span>${mc(S, third)}</div>` : `<div><span>Third already sold</span>rest rides</div>`}<div><span>${p.half ? 'Trailing stop (12% under high)' : be ? 'Stop (break-even)' : 'Stop'}</span>${mc(S, p.stopFloor)}</div></div>`;
      } else if (p.bounce) posHtml = `<div class="kv"><div><span>Paid</span>${usd(p.cost)}</div><div><span>Worth now</span><b class="${v>=p.cost?'up':'dn'}">${usd(v)} (${sgn(v-p.cost)})</b></div><div><span>Bought at (bounce)</span>${mc(S, p.entry)}</div><div><span>Next resistance${p.bounce.reached ? ' (reached, giving it room)' : ''}</span>${mc(S, p.bounce.res)}</div><div><span>Stop${p.bounce.legs ? ' (moved up)' : ' (under support)'}</span>${mc(S, p.bounce.stop)}</div></div>`;
    }
    // owner (Dec 5 6:54 AM CT): a card holding a trade showed +$0.00 / 0 trades. P&L now includes the open trade
    // (value + partial sales - money in), and Trades counts it.
    const P0 = S.pos && typeof S.pos === 'object' && S.pos.qty ? S.pos : null;
    const openPnl = P0 ? ((P0.value ?? P0.qty * (S.price || P0.entry)) + (P0.outSoFar || 0) - (P0.capIn ?? P0.cost)) : 0;
    const pnl = b.key === 'scalper' ? (S.equity ?? S.cash) - 300 : (S.totalPnl || 0) + openPnl;
    // Dec 3: real-money buys are a share of the whole balance set by confidence, not a fixed dollar amount
    const SIZE = () => isLive ? '10-35% of balance by confidence' : usd(c.buySize,0) + ' a buy';
    const rule = b.key === 'scalper' ? 'Scans trending coins (practice only)' : c.pullbackPct ? `Buys ${c.pullbackPct}%+ pullbacks · half off at +${c.partialTpPct}% · runner rides · stop −${c.stopLossPct}% · ${SIZE(b)}` : c.dipFromHighPct ? `Buys ${c.dipFromHighPct}% under 24h high · sells +${c.takeProfitPct}% · stop −${c.stopLossPct}%${c.trailStartPct ? ' (rises once up ' + c.trailStartPct + '%)' : ''} · ${SIZE(b)}` : c.dipPct ? `Buys a ${c.dipPct}% dip · +${c.takeProfitPct}% / −${c.stopLossPct}%` : '';
    return `${withTitle ? `<h3>${esc(b.name)} <span class="pill ${isLive?'live':''}">${isLive?'REAL MONEY':'PRACTICE'}</span></h3>` : ''}
      <div class="note" style="margin:0">${esc(rule)}</div>
      ${p ? posHtml : ''}${plain(b, S)}${b.test ? '<div class="now">Why it was added: ' + esc(b.test) + '</div>' : ''}
      <div class="kv"><div><span>Now</span>${mc(S, S.price)}</div><div><span>${isLive?'Real':'Practice'} P&amp;L${P0 ? ' (incl. open)' : ''}</span><b class="${pnl>=0?'up':'dn'}">${sgn(pnl)}</b></div><div><span>Trades</span>${(S.closed||[]).length}${P0 ? ' closed + 1 open' : ''}</div><div><span>Updated</span>${esc(ago(S.updated))}</div></div>
      ${S.levels && (S.levels.support || S.levels.resistance) ? `<div class="kv"><div><span>Support (1h/daily/weekly)</span>${mc(S, S.levels.support)}</div><div><span>Resistance</span>${mc(S, S.levels.resistance)}</div><div><span>Next resistance</span>${mc(S, S.levels.next)}</div></div>` : ''}
      ${Number.isFinite(S.confidence) ? `<div class="now">Confidence: <b class="${S.confidence>=75?'up':S.confidence<50?'dn':''}">${S.confidence}/100 ${S.confidence>=75?'(high: buys 35% of the account, no dollar cap)':S.confidence>=70?'(buys 20% of the account, no dollar cap)':'(under 70: no buy)'}</b><br><span class="note" style="margin:0">${esc(S.confWhy || '')}</span></div>` : ''}
      ${S.v3 && S.v3.score != null ? (() => { const L = (S.v3Log || []), d = L.filter(r => r.done), w = d.filter(r => r.result === 'win').length, l = d.filter(r => r.result === 'loss').length; return `<div class="now">Test score V3 (no money): <b>${S.v3.score}/100</b>${S.v3.type ? ' · ' + esc(S.v3.type) : ''}${S.opp2 ? ' · setup: <b>' + esc(S.opp2.primary) + '</b>' + ((S.opp2.labels || []).length > 1 ? ' (+ ' + S.opp2.labels.slice(1).map(x => esc(x.label)).join(', ') + ')' : '') + ((S.opp2.conflicts || []).length ? ' · warning: ' + S.opp2.conflicts.map(x => esc(x.label)).join(', ') : '') : S.opp ? ' · setup: <b>' + esc(S.opp.type) + '</b>' : ''}${S.v3.gate ? ' · ' + esc(S.v3.gate) : ''} · would-buys ${L.length} (${w} hit +10% first, ${l} hit −5% first, ${L.length - d.length} open)<br><span class="note" style="margin:0">${S.v3.parts ? Object.entries(S.v3.parts).map(([k, v]) => esc(k) + ' ' + v).join(' · ') : ''}</span></div>`; })() : ''}
      ${(S.xsLog || []).length ? (() => { const L = S.xsLog, ks = ['W3', 'X2', 'CONF1', 'TF1', 'HYB1', 'HYB1R', 'ALLTP']; return `<div class="now">Exit test (no money, ${L.length} finished trades): versus the live exit rules, per trade: ${ks.map(k => { const d = L.map(r => r.diffVsJ?.[k]).filter(Number.isFinite); return esc(k) + ' ' + (d.length ? (d.reduce((a, b) => a + b, 0) / d.length >= 0 ? '+' : '−') + '$' + Math.abs(d.reduce((a, b) => a + b, 0) / d.length).toFixed(2) : '—'); }).join(' · ')}</div>`; })() : ''}
      ${S.guard && S.pos ? `<div class="now">Fast stop watch: ${S.guard.checks} quick price checks (every 1.5 s near the stop or with a profit lock), ${S.guard.wakes} early wake-ups</div>` : ''}
      ${(S.lessons2 || []).length ? `<div class="now review"><b>Lessons from this coin's losses</b> (checked before every buy): next buy needs ${S.lessons2.map(l => esc(l.label)).join(' · ')}. Each ends after 2 winning sales.</div>` : ''}
      ${S.tune && (S.tune.stopPct || S.tune.tp1 || S.tune.minConf) ? `<div class="now review"><b>Custom settings for this coin</b> (learned from its losses): ${[S.tune.stopPct && 'stop −' + S.tune.stopPct + '%', S.tune.tp1 && 'first sale at +' + S.tune.tp1 + '%', S.tune.minConf && 'buys only at confidence ' + S.tune.minConf + '+'].filter(Boolean).join(' · ')}${(S.tune.notes || []).length ? '<br><span class="note" style="margin:0">' + S.tune.notes.slice(0, 4).map(esc).join('<br>') + '</span>' : ''}</div>` : ''}
      ${S.reviewStats ? `<div class="now review"><b>Loss reviews for this coin:</b> ${S.reviewStats.losses} checked · selling was right ${S.reviewStats.sellWasRight} · a wider stop would have won ${S.reviewStats.widerStopWouldWin} · needed a better entry ${S.reviewStats.betterEntry}${S.suggestion ? '<br><b>Suggestion:</b> ' + esc(S.suggestion) : ''}</div>` : ''}
      ${p && (p.addLog || []).length ? `<div class="now">Added ${(p.addLog || []).length} time${(p.addLog || []).length > 1 ? 's' : ''} (${(p.addLog || []).map(x => usd(x.cost)).join(' + ')}). Each $10 step add has its own 20% trailing stop.</div>` : ''}
      ${p ? '' : posHtml}
      ${S.alert ? `<div class="now"><b class="dn">Alert:</b> ${esc(S.alert)}</div>` : ''}
      ${S.priceAt && Date.now() - S.priceAt > 60e3 ? `<div class="now"><b class="dn">Price is ${Math.round((Date.now() - S.priceAt) / 60e3)} min old</b>: stops can't be checked until a fresh price arrives.</div>` : ''}
      ${S.pendingTx ? `<div class="now">Waiting to confirm whether its last ${esc(S.pendingTx.kind || 'trade')} went through. Nothing else is sent until then.</div>` : ''}
      <div class="now">Right now: <b>${esc(S.waiting || (b.key==='scalper' ? 'scanning' : '–'))}</b>${S.lastError ? '<br>Problem: ' + esc(S.lastError) : ''}</div>
      ${b.page && b.page !== '#' ? `<div class="now"><a href="${b.page}">Full page</a></div>` : ''}`;
  }

// ---- Screener (Tests tab). Read-only list from the scanner job. ----
let SCR = null, FILTER = 'all';
async function loadScreener() {
  try { const r = await fetch(RAW + 'screener-data/screener.json?t=' + Date.now(), {cache: 'no-store'}); SCR = r.ok ? await r.json() : null; } catch (e) { SCR = null; }
  drawScreener();
}
const pct = v => v == null || !isFinite(v) ? '–' : (v >= 0 ? '+' : '') + Number(v).toFixed(1) + '%';
const big = v => v == null || !isFinite(v) ? '–' : v >= 1e9 ? '$' + (v/1e9).toFixed(1) + 'B' : v >= 1e6 ? '$' + (v/1e6).toFixed(1) + 'M' : v >= 1e3 ? '$' + Math.round(v/1e3) + 'K' : '$' + Math.round(v);
const age = h => h == null ? '–' : h < 1 ? Math.round(h * 60) + ' min' : h < 48 ? Math.round(h) + ' hr' : Math.round(h / 24) + ' days';
function spark(xs) {
  xs = (xs || []).filter(Number.isFinite);
  if (xs.length < 2) return '<svg viewBox="0 0 100 40"></svg>';
  const lo = Math.min(...xs), hi = Math.max(...xs), r = hi - lo || 1;
  const pts = xs.map((v, i) => (i / (xs.length - 1) * 100).toFixed(1) + ',' + (37 - (v - lo) / r * 34).toFixed(1)).join(' ');
  const col = xs[xs.length - 1] >= xs[0] ? 'var(--up)' : 'var(--dn)';
  return `<svg viewBox="0 0 100 40" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="${col}" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
}
function drawScreener() {
  if (!SCR || !Array.isArray(SCR.coins)) { $('scrStatus').textContent = 'The scanner is starting up. The first list should appear within about 10 minutes.'; $('coins').innerHTML = ''; return; }
  const key = $('sort').value;
  let cs = SCR.coins.filter(c => FILTER === 'all' ? true : FILTER === 'safe' ? c.safe : c.flags?.[FILTER]);
  cs.sort((a, b) => key === 'ageHours' ? (a.ageHours ?? 1e9) - (b.ageHours ?? 1e9) : (b[key] ?? -1e18) - (a[key] ?? -1e18));
  $('scrStatus').textContent = `${SCR.coins.length} coins listed${SCR.scanned ? ' (from ' + SCR.scanned + ' checked across ' + SCR.lists + ' Jupiter lists)' : ''}, ${cs.length} shown. Updated ${ago(SCR.updated)}. A flag is a pattern, not a buy signal.` + (SCR.tiers ? ` Funnel: ${SCR.tiers.broad} found → ${SCR.tiers.liquidityOk} with $40K+ liquidity → ${SCR.tiers.listed} listed → ${SCR.tiers.passSafety} pass every safety check → ${SCR.tiers.autoCandidates} can be tested for real money. Most common reasons: ` + Object.entries(SCR.rejectReasons || {}).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => k + ' (' + v + ')').join(', ') + '.' : '');
  $('coins').innerHTML = cs.map(c => {
    const f = c.flags || {};
    const flags = [f.longHandle && `<span class="flag hot">Long handle${c.handleMinutes ? ' · ' + age(c.handleMinutes / 60) : ''}</span>`, f.cupHandle && '<span class="flag hot">Cup &amp; handle</span>', f.uptrend1h && '<span class="flag ok">1h up</span>', f.volumeSpike && '<span class="flag ok">Volume spike</span>', c.safe ? '<span class="flag ok">Passes safety</span>' : `<span class="flag bad">Risky: ${esc((c.safeFails || []).join(', ') || 'failed checks')}</span>`].filter(Boolean).join(' ');
    return `<section class="panel coin"><h3>${esc(c.symbol || '?')} <span class="sub">${esc(c.name || '')}</span></h3>
      <div class="sub mono">${esc(c.mint)}</div>
      <div class="kv"><div><span>Running for</span>${age(c.ageHours)}</div><div><span>Market cap</span>${big(c.mcap)}</div><div><span>Liquidity</span>${big(c.liq)}</div><div><span>24h volume</span>${big(c.vol24h)}</div><div><span>Holders</span>${c.holders != null ? Number(c.holders).toLocaleString() : '–'}${c.top10Pct != null ? ' · top 10 own ' + Math.round(c.top10Pct) + '%' : ''}</div></div>
      <div class="sparks"><div>5 min chart <b class="${c.ch5m>=0?'up':'dn'}">${pct(c.ch5m)}</b>${spark(c.spark5m)}</div><div>1 hour chart <b class="${c.ch1h>=0?'up':'dn'}">${pct(c.ch1h)}</b>${spark(c.spark1h)}</div><div>1 day chart <b class="${c.ch24h>=0?'up':'dn'}">${pct(c.ch24h)}</b>${spark(c.spark1d)}</div></div>
      <div class="chips" style="margin-bottom:0">${flags}</div></section>`;
  }).join('') || '<div class="empty">No coins match this filter right now.</div>';
}
$('filters').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; FILTER = b.dataset.f; for (const x of $('filters').querySelectorAll('button')) x.setAttribute('aria-pressed', x === b); drawScreener(); });
$('sort').onchange = drawScreener;
function showTab() {
  const t = location.hash === '#tests', k = location.hash === '#kraken';
  $('realView').hidden = t || k; $('testView').hidden = !t; if ($('krakenView')) $('krakenView').hidden = !k;
  $('tabReal').setAttribute('aria-selected', !t && !k); $('tabTests').setAttribute('aria-selected', t); if ($('tabKraken')) $('tabKraken').setAttribute('aria-selected', k);
}
addEventListener('hashchange', showTab); showTab();
loadScreener(); setInterval(loadScreener, 120e3);
$('refreshBtn').onclick = () => { load(); loadScreener(); };
// bw-gzip (owner Dec 8): skip refreshes while the page is hidden (phone locked / other app) to save server bandwidth; refresh on return.
load(); setInterval(() => { if (document.visibilityState !== 'hidden') load(); }, 75e3); document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });

// ---------- Where the money went (from the wallet's own on-chain history, refreshed every 30 min) ----------
// Progress bar (Dec 3 fix): it used to show max(0, P&L), so it sat at 0% while the bots were down and never moved.
// Now it uses the wallet's real result (value now minus what was deposited) when the wallet history is loaded,
// and shows how far down it is when it's below zero.
function showProgress() {
  // Dec 3 fix: the wallet history can't always read the coin accounts (free Solana server refuses), so its "value now"
  // was SOL only and showed "Down $53". Use this page's own total (SOL cash + every open trade) against the deposits.
  if (deposited != null && lastWallet != null) walletNet = lastWallet - deposited;
  const net = walletNet ?? lastLivePnl; if (net == null) return;
  if (deposited && lastWallet != null) { const d = lastWallet - deposited; $('allTime').innerHTML = `<span class="${d >= 0 ? 'up' : 'dn'}">${sgn(d)} (${d >= 0 ? '+' : ''}${(d / deposited * 100).toFixed(1)}%)</span> <span class="sub">since you deposited ${usd(deposited)}</span>`;
    if ($('qAll')) $('qAll').innerHTML = `All time: <b class="${d >= 0 ? 'up' : 'dn'}">${d >= 0 ? 'up' : 'down'} ${usd(Math.abs(d))} (${d >= 0 ? '+' : '−'}${Math.abs(d / deposited * 100).toFixed(1)}%)</b> <span class="sub">wallet ${usd(lastWallet)} (cash + open trades) vs ${usd(deposited)} deposited in total</span>`; // owner Dec 7: all-time result at the top
    // Owner (Dec 3): the wallet sits mostly in SOL, so SOL's own price moves the total. Split the change into
    // "SOL price" (what the same SOL amount gained or lost) and "trading" (everything the bots did, in SOL terms).
    const P = SNAP?.solPrice || solNowPx;
    if (depSol && P && $('solSplit')) { const P0 = deposited / depSol, inSol = lastWallet / P, solFx = inSol * (P - P0), trade = (inSol - depSol) * P0;
      $('solSplit').innerHTML = `SOL price <b>$${P.toFixed(2)}</b> (${P >= P0 ? '+' : ''}${((P / P0 - 1) * 100).toFixed(1)}% since your deposits at $${P0.toFixed(2)})<br>From SOL's price: <b class="${solFx >= 0 ? 'up' : 'dn'}">${sgn(solFx)}</b> · From trading and fees: <b class="${trade >= 0 ? 'up' : 'dn'}">${sgn(trade)}</b>`; } }
  // Dec 3 review fix: the bot's own result and the separate $375 goal are shown apart, in plain words.
  const prog = Math.max(0, Math.min(1, net / GOAL));
  $('prog').style.width = (prog * 100).toFixed(1) + '%';
  const at = ' Updated ' + new Date().toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'}) + '.';
  const botLine = walletNet != null && deposited != null ? 'Bot result: ' + sgn(net) + ' (wallet ' + usd(lastWallet) + ' vs ' + usd(deposited) + ' deposited).' : 'Bot result: ' + sgn(net) + '.';
  $('progT').textContent = botLine + ' Goal: win back your earlier $' + GOAL + ' manual-trading loss. '
    + (net >= 0 ? usd(net) + ' of $' + GOAL + ' so far (' + (prog * 100).toFixed(1) + '%).' : 'The bot has to make back its own ' + usd(-net) + ' first, then $' + GOAL + ' more: ' + usd(GOAL - net) + ' in total.') + at;
}
async function loadMoney() {
  let A = await fromServer('audit-data/audit.json');
  if (!A) { try { const r = await fetch(RAW + 'audit-data/audit.json?t=' + Date.now(), {cache: 'no-store'}); if (!r.ok) return; A = await r.json(); } catch (e) { return; } }
  const p = A.solPriceNow, sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
  const WD = A.withdrawals || [], D = sum(A.deposits, d => d.dSol) + sum(WD, d => d.dSol), X = sum(A.deposits, d => d.dSol * (d.solPrice || p)) + sum(WD, d => d.dSol * (d.solPrice || p)); // wd-audit: withdrawals (negative dSol) come off what you put in
  const swaps = A.txs.filter(t => t.kind === 'swap'), others = A.txs.filter(t => t.kind === 'other'), refunds = A.txs.filter(t => t.kind === 'rent_refund');
  const S = sum(swaps, t => t.dSol), Fs = sum(swaps, t => t.fee), O = sum(others, t => t.dSol), RR = sum(refunds, t => t.dSol), R = A.rentLocked;
  // Dec 3 review fix: coins are valued from the whole-wallet reading (Jupiter's live balances), never from the audit's
  // old coin list, which the free Solana server stopped updating (it priced coins sold hours ago: the $27.37 total).
  const T = SNAP ? SNAP.coinsUsd : (lastCoins || 0), nEmpty = A.accounts.filter(a => !a.ui).length;
  const rows = [
    ['You deposited', X, A.deposits.map(d => `${d.dSol.toFixed(4)} SOL on ${when(d.at)} at $${(d.solPrice || p).toFixed(2)}`).join('; ')],
    ['SOL price change since then', D * p - X, `SOL is $${p.toFixed(2)} now. The wallet holds SOL, so this moves with the SOL price.`],
    ['Trades (buys, sells, swap costs, coins still held)', (S + Fs + R) * p + T, `${swaps.length} swaps`],
    ['Solana network fees', -Fs * p, `${swaps.length} transactions`],
    ['Parked in coin accounts (refundable)', -R * p, `${A.accounts.length} coin accounts, ${nEmpty} empty. Solana holds about $0.11 per coin account; it comes back when an empty one is closed.`],
  ];
  if (Math.abs(RR) > 1e-6) rows.push(['Rent refunds (empty coin accounts closed)', RR * p, `${refunds.length} accounts closed. Not deposits.`]);
  if (Math.abs(O) > 1e-6) rows.push(['Failed transactions and other moves', O * p, `${others.length} transactions (${A.failedTx || 0} failed transactions, each still paid a network fee)`]);
  const now = A.solNow * p + T;
  deposited = X; depSol = D; solNowPx = p; walletNet = now - X; showProgress(); EQ_DEPS = A.deposits.map(d => [typeof d.at === 'number' ? d.at : Date.parse(d.at), d.dSol * (d.solPrice || p)]); drawEq();
  $('money').innerHTML = rows.map(([k, v, n]) => `<tr><td style="white-space:normal">${esc(k)}<div class="n">${esc(n)}</div></td><td class="${v >= 0 ? 'up' : 'dn'}" style="text-align:right;white-space:nowrap">${v >= 0 ? '+' : '\u2212'}$${Math.abs(v).toFixed(2)}</td></tr>`).join('')
    + `<tr><td style="white-space:normal"><b>In the wallet now</b> (SOL + coins)</td><td style="text-align:right"><b>$${now.toFixed(2)}</b></td></tr>`;
  $('moneyNote').textContent = (SNAP ? '' : 'Coin values are only the open trades right now (whole-wallet reading not available). ') + 'From the wallet\'s own Solana history, checked ' + ago(A.at) + '. The rows add up to what is in the wallet. "Closed trades" + "Open trades" above count only what the bots made or lost trading.';
}
setInterval(() => { if (document.visibilityState !== 'hidden') loadMoney(); }, 60e3);
// eq-chart (owner Dec 8 "line graph at the top ... my wallet history ... versus what we're trying to get back"):
// wallet value (cash + open trades) every 30 min since the start, against the money put in (steps up at each deposit).
// Reads the small equity-long.json (one reading per 30 min) every 10 min only, to save server bandwidth.
var EQ_DEPS = null, EQ_L = null, EQ_AT = 0;
async function loadEq() {
  try {
    if (!EQ_L || Date.now() - EQ_AT > 10 * 60e3) { const L = await fromServer('audit-data/equity-long.json'); if (Array.isArray(L) && L.length) { EQ_L = L; EQ_AT = Date.now(); } }
    drawEq();
  } catch (e) { console.log('eq chart', e.message); }
}
function drawEq() {
  const box = document.getElementById('eqChart'); if (!box) return;
  if (!Array.isArray(EQ_L) || EQ_L.length < 2) { box.hidden = true; return; }
  const deps = (EQ_DEPS || []).filter(d => Number.isFinite(d[0]) && d[1] > 0).sort((a, b) => a[0] - b[0]);
  const pts = EQ_L.map(([t, v]) => [t, v]).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (lastWallet != null && lastWallet > 0) pts.push([Date.now(), lastWallet]);
  const t0 = deps.length ? Math.min(deps[0][0], pts[0][0]) : pts[0][0], t1 = Date.now();
  const putIn = t => deps.reduce((a, d) => a + (d[0] <= t ? d[1] : 0), 0);
  const putNow = deps.length ? putIn(t1) : (deposited || 0);
  const vals = pts.map(p => p[1]).concat(putNow ? [putNow] : []), lo0 = Math.min(...vals), hi0 = Math.max(...vals), pad = Math.max(2, (hi0 - lo0) * 0.08);
  const lo = Math.max(0, lo0 - pad), hi = hi0 + pad;
  const W = 340, H = 150, L = 34, R = 8, T = 10, B = 20;
  const x = t => L + (t - t0) / Math.max(1, t1 - t0) * (W - L - R), y = v => T + (hi - v) / Math.max(1e-9, hi - lo) * (H - T - B);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + x(p[0]).toFixed(1) + ' ' + y(p[1]).toFixed(1)).join(' ');
  let dep = '';
  if (deps.length) { const s0 = Math.max(t0, deps[0][0]); let v = putIn(s0); dep = `M${x(s0).toFixed(1)} ${y(v).toFixed(1)}`; for (const d of deps) if (d[0] > s0) { dep += ` L${x(d[0]).toFixed(1)} ${y(v).toFixed(1)}`; v += d[1]; dep += ` L${x(d[0]).toFixed(1)} ${y(v).toFixed(1)}`; } dep += ` L${x(t1).toFixed(1)} ${y(v).toFixed(1)}`; }
  else if (putNow) dep = `M${x(t0).toFixed(1)} ${y(putNow).toFixed(1)} L${x(t1).toFixed(1)} ${y(putNow).toFixed(1)}`;
  // grid: 3 dollar levels, one tick per day (CT)
  let grid = '';
  for (let i = 0; i < 3; i++) { const v = lo + (hi - lo) * (i + 0.5) / 3, yy = y(v).toFixed(1); grid += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="var(--rule)" stroke-width=".6"/><text x="${L - 4}" y="${(+yy + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--mute)">$${Math.round(v)}</text>`; }
  const days = (t1 - t0) / 864e5, step = days > 20 ? 7 : days > 8 ? 2 : 1;
  const d0 = new Date(new Date(t0).toLocaleString('en-US', {timeZone: 'America/Chicago'})); d0.setHours(24, 0, 0, 0);
  const off = new Date(t0).getTime() - new Date(new Date(t0).toLocaleString('en-US', {timeZone: 'America/Chicago'})).getTime();
  for (let k = 0, t = d0.getTime() + off; t < t1 && k < 60; t += step * 864e5, k++) { const xx = x(t).toFixed(1); grid += `<line x1="${xx}" x2="${xx}" y1="${T}" y2="${H - B}" stroke="var(--rule)" stroke-width=".4"/><text x="${xx}" y="${H - 6}" text-anchor="middle" font-size="9" fill="var(--mute)">${new Date(t).toLocaleDateString('en-US', {timeZone: 'America/Chicago', month: 'short', day: 'numeric'})}</text>`; }
  const now = pts[pts.length - 1][1], gap = now - putNow, col = gap >= 0 ? 'var(--up)' : 'var(--dn)';
  const best = pts.reduce((a, p) => p[1] > a[1] ? p : a, pts[0]);
  box.hidden = false;
  box.innerHTML = `<div style="font-size:13px;font-weight:600;margin-bottom:2px">Wallet vs money put in</div>
<svg viewBox="0 0 ${W} ${H}" style="display:block;width:100%;height:auto;max-width:560px" role="img" aria-label="Wallet value over time compared with the money deposited">${grid}
${dep ? `<path d="${dep}" fill="none" stroke="var(--mute)" stroke-width="1.4" stroke-dasharray="4 3"/>` : ''}
<path d="${line}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
<circle cx="${x(pts[pts.length - 1][0]).toFixed(1)}" cy="${y(now).toFixed(1)}" r="3" fill="${col}"/></svg>
<div class="sub" style="font-size:12px;line-height:1.45">
<span style="color:${col};font-weight:600">━ Wallet ${usd(now)}</span> &nbsp; <span>┅ Put in ${usd(putNow)}</span><br>
${gap >= 0 ? `Up ${usd(gap)} on what you put in.` : `${usd(-gap)} to get back to even.`} Then the goal is your earlier $${GOAL} loss: ${usd(Math.max(0, putNow + GOAL - now))} to go in total. Best so far ${usd(best[1])} (${new Date(best[0]).toLocaleDateString('en-US', {timeZone: 'America/Chicago', month: 'short', day: 'numeric'})}).</div>`;
}
loadEq(); setInterval(() => { if (document.visibilityState !== 'hidden') loadEq(); }, 75e3);
// Dec 4 fix: the hunt board and server-health box below sit outside this block and could not see these helpers
// ('fromServer is not defined'), so they never loaded. Share them.
Object.assign(globalThis, {fromServer, $, esc, ago, sgn, usd, short, bandOf});
}

// ---------- Hunt board (owner, Dec 3 9:17 PM CT): discovery funnel, sections, rotation log, repeat-trading stats ----------
async function loadFunnel() {
  const F = await fromServer('audit-data/funnel.json'), box = $('huntBoard'); if (!box) return;
  if (!F || !F.levels) { box.innerHTML = '<div class="empty" style="padding:14px">Hunt board loading (the server writes it once a minute).</div>'; return; }
  const L = F.levels, n = v => v == null ? '–' : Number(v).toLocaleString(), age = Math.round((Date.now() - F.at) / 60e3);
  const sec = ['OPEN POSITIONS', 'UP ON THE HOUR AND THE DAY', 'PRIME', 'IN THE HUNT', 'DEVELOPING', 'BROADER WATCHLIST'];
  const line = h => { const [bn, cl] = h.holding ? ['HOLDING', h.pnlPct >= 0 ? 'c-g' : 'c-r'] : bandOf(h.conf, h.stale);
    return `<div class="hrow"><span class="dotc ${cl}"></span><b>${esc(h.coin || '?')}</b> <span class="sub">${h.holding ? (h.pnlPct == null ? '' : (h.pnlPct >= 0 ? '+' : '') + h.pnlPct + '%') : (h.conf ?? '–') + ' · ' + ((h.conf ?? 0) >= 78 ? 'buy-ready' : 'on deck, needs 78')}${h.setup ? ' · ' + esc(h.setup) : ''}${h.kind === 'rotating' ? ' · rotating' : h.kind === 'screener' ? ' · screener' : ''}</span>${!h.holding && h.plan ? `<div class="sub">Plan: buy ${h.plan.entryMc ? kmc(h.plan.entryMc) + ' MC' : 'now'}${h.plan.planned ? ' (limit)' : ''} · goal +${h.plan.targetPct}%${h.plan.entryMc ? ' (' + kmc(h.plan.entryMc * (1 + h.plan.targetPct / 100)) + ')' : ''} · stop −${h.plan.stopPct}% · ${h.plan.size ? usd(h.plan.size) + ' in · expected ' + sgn(h.plan.expUsd) : 'expected ' + (h.plan.expPct >= 0 ? '+' : '') + h.plan.expPct + '%'} <span class="sub">(${esc(h.plan.expBasis)})</span></div>` : ''}${!h.holding && h.blocked ? `<div class="sub">Holding it back: ${esc(short(h.blocked, 90))}</div>` : ''}</div>`; };
  let html = `<p class="note" style="margin:0 0 6px"><b>Funnel:</b> ${n(L.broad)} found → ${n(L.liquidityOk)} with $40K+ liquidity → ${n(L.screened)} screened → <b>${n(L.qualified)}</b> pass every safety check → <b>${n(L.detailed)}</b> scored → <b>${n(L.hunt)}</b> in the hunt → <b>${n(L.funded)}</b> funded${age > 5 ? ` <b class="dn">(${age} min old)</b>` : ''}</p>`;
  html += F.noneAttractive ? '<p class="now" style="margin:6px 0"><b>No coin is attractive right now.</b> Nothing is at 78+ buy confidence, so the bots are waiting. That is the honest reading, not a fault.</p>' : `<p class="now" style="margin:6px 0"><b>${F.attractive}</b> coin${F.attractive === 1 ? '' : 's'} at 70+ confidence (buys need 78+).</p>`;
  const hid80 = (F.hunt || []).filter(h => !h.holding && !((h.conf ?? -1) >= 75)).length; // hunt80: only open trades and coins at 78+ are shown
  html += `<p class="note" style="margin:0 0 6px">Showing open trades and coins at confidence 75+ only: 78+ = buy-ready, 75-77 = on deck (buys need 78). ${hid80} coin${hid80 === 1 ? '' : 's'} under 75 ${hid80 === 1 ? 'is' : 'are'} still watched in the background.</p>`;
  for (const s of sec) { const hs = (F.hunt || []).filter(h => h.section === s && (h.holding || (h.conf ?? -1) >= 75)); if (!hs.length) continue;
    const body = hs.map(line).join('');
    html += s === 'BROADER WATCHLIST' ? `<details class="fold2"><summary><b>${s}</b> <span class="sub">(${hs.length})</span></summary>${body}</details>` : `<h3 class="hs">${s} <span class="sub">(${hs.length})</span></h3>${body}`; }
  const W = F.watchlist || [];
  if (W.length) html += `<details class="fold2"><summary><b>Next in line</b> <span class="sub">(${W.length} safe coins without a bot, by discovery score)</span></summary>${W.map(w => `<div class="hrow"><b>${esc(w.coin)}</b> <span class="sub">${w.discovery == null ? 'no data yet' + (w.missing?.length ? ' (' + esc(w.missing.join(', ')) + ')' : '') : 'discovery ' + w.discovery}</span>${w.why?.length ? `<div class="sub">${esc(w.why.join(' · '))}</div>` : ''}</div>`).join('')}<p class="note">Discovery score ranks coins that have no bot yet. It never buys: a promoted coin still needs 70+ buy confidence. A coin gets a bot at ${F.params.promoteMin}+ held for ${F.params.promoteChecks} checks; it swaps in only if ${F.params.swapMargin}+ points better than the weakest idle bot; a bot keeps its slot at least ${F.params.minStayMin} min; bots holding a trade are never stopped.</p></details>`;
  const E = F.events || [];
  const up = k => ['promoted', 'woke', 'probe'].includes(k), lbl = {promoted: '▲ promoted', demoted: '▼ demoted', parked: '⏸ parked', woke: '▶ woke', probe: '🔎 probe', 'probe done': '🔎 probe result'};
  html += `<details class="fold2"><summary><b>Ticker changes, last 24 h</b> <span class="sub">(${E.length ? E.length + ', last ' + ago(E[0].at) : 'none yet'})</span></summary>${E.map(e => `<div class="hrow"><b class="${up(e.kind) ? 'up' : 'dn'}">${lbl[e.kind] || esc(e.kind)} ${esc(e.coin)}</b> <span class="sub">${esc(ago(e.at))}</span><div class="sub">${esc(e.why)}</div></div>`).join('') || '<p class="note">No changes in the last 24 h.</p>'}</details>`;
  const PL = F.pool;
  if (PL) html += `<details class="fold2"><summary><b>Shared watch pool</b> <span class="sub">(${PL.parked.length} coins watched without a bot thread · ${PL.threadsRunning} rotating threads running)</span></summary>`
    + `<p class="note">Parked coins stay on the list and are watched centrally. They wake on an early setup sign (rising lows, breakout, support recovery, buyers or volume picking up, stronger than the market, score jump), not only after a pump. A wake only asks the coin's own bot to look; the normal buy rules decide.</p>`
    + `<p class="note"><b>Is the pool missing buys?</b> Test wakes every 20 min, picked across 7 groups. ${PL.recall.probes} test${PL.recall.probes === 1 ? '' : 's'}, ${PL.recall.missed} reached 70+ (missed). Normal wakes that reached 70+: ${PL.recall.TP ?? 0} of ${(PL.recall.TP ?? 0) + (PL.recall.FP ?? 0)}.${PL.recall.latency ? ' Wake to first check: about ' + Math.round(PL.recall.latency.p50Ms / 1e3) + ' s.' : ''}</p>`
    + PL.parked.map(p => `<div class="hrow"><span class="dotc ${p.signal ? 'c-y' : 'c-n'}"></span><b>${esc(p.coin)}</b> <span class="sub">${esc(p.status || 'Parked')} · score ${p.discovery ?? '–'} · parked ${esc(ago(p.since))}</span><div class="sub">${esc(p.signal || p.why)}</div></div>`).join('') + '</details>';
  const R = F.repeat ? Object.entries(F.repeat).sort((a, b) => b[1].positions - a[1].positions) : [];
  if (R.length) html += `<details class="fold2"><summary><b>Repeat trading by coin</b> <span class="sub">(whole positions, after costs)</span></summary><div class="scroll"><table><thead><tr><th>Coin</th><th>Trades</th><th>In</th><th>Net</th><th>Win</th><th>Avg win</th><th>Avg loss</th><th>Re-buys &lt;1 h</th><th>Campaigns</th></tr></thead><tbody>${R.map(([c, r]) => `<tr><td>${esc(c)}</td><td>${r.positions}</td><td>${usd(r.invested)}</td><td class="${r.net >= 0 ? 'up' : 'dn'}">${sgn(r.net)}</td><td>${r.winRate ?? '–'}%</td><td>${r.avgWin == null ? '–' : sgn(r.avgWin)}</td><td>${r.avgLoss == null ? '–' : sgn(r.avgLoss)}</td><td>${r.reentries}</td><td>${r.campaigns}</td></tr>`).join('')}</tbody></table></div><p class="note">Net already includes trading costs (estimated about 3% of what went in per round trip). Re-buys = a new buy within an hour of the last sale.</p></details>`;
  box.innerHTML = html;
}

// ---------- Server health (MB-50, Dec 3 9:45 PM CT): memory against the 2 GB limit, load level, bots, restarts ----------
async function loadHealth() {
  const M = await fromServer('audit-data/memory.json'), el = $('healthBox'); if (!el) return;
  if (!M || !M.rssMb) { el.innerHTML = '<b>Server health:</b> no reading yet.'; return; }
  const lim = M.limitMb || 2048, pct = Math.round(M.rssMb / lim * 100), up = Math.round((Date.now() - (M.startedAt || M.at)) / 60e3), age = Math.round((Date.now() - M.at) / 60e3);
  const name = M.state || (up < 10 ? 'RECOVERING' : M.level >= 3 ? 'NEW PURCHASES DEFERRED' : M.level === 2 ? 'IDLE WORKLOAD REDUCED' : M.level === 1 ? 'DISCOVERY LIMITED' : pct >= 63 ? 'ELEVATED' : 'NORMAL');
  const col = {NORMAL: 'c-g', ELEVATED: 'c-y', RECOVERING: 'c-y', 'DISCOVERY LIMITED': 'c-o', 'IDLE WORKLOAD REDUCED': 'c-o', 'NEW PURCHASES DEFERRED': 'c-r', 'PROTECTIVE EXECUTION DEGRADED': 'c-r'}[name] || 'c-y';
  const n = v => Math.round(v).toLocaleString(), gr = M.growthMbPerMin;
  const lastEv = (M.levelEvents || []).slice(-1)[0], C = M.container;
  el.innerHTML = (M.protective?.length ? `<div class="dn"><b>Protection problem:</b> ${M.protective.map(esc).join('; ')}</div>` : '') + `<span class="dotc ${col}"></span><b>Server health: ${name}</b> · memory <b>${n(M.rssMb)} of ${n(lim)} MiB</b> (${pct}%) · room left ${n(M.headroomMb ?? lim - M.rssMb)} MiB`
    + (C ? ` · container ${n(C.workingSetMiB)} MiB` : '') + (lastEv ? ` · last level change ${esc(ago(lastEv.at))}: ${esc(lastEv.reason || lastEv.note)}` : '')
    + (gr != null ? ` · trend ${gr >= 0 ? '+' : ''}${Math.round(gr)} MiB/min` : '')
    + ` · highest ${M.peak24hMb != null ? 'in 24 h ' + n(M.peak24hMb) : 'since restart ' + n(M.peakMb)} MiB`
    + (M.cpu ? ` · CPU ${Math.round(M.cpu.coresUsed * 100)}% of 1 core` : '')
    + ` · ${M.running}/${M.bots} bots running · ${M.holding ?? '?'} open trade${M.holding === 1 ? '' : 's'} protected`
    + ` · last restart ${up < 90 ? up + ' min' : Math.round(up / 60) + ' h'} ago${M.restarts24h != null ? ` (${M.restarts24h} in 24 h)` : ''}`
    + `${M.startQueue ? ` · ${M.startQueue} idle bot${M.startQueue === 1 ? '' : 's'} waiting for memory` : ''}${age > 5 ? ` <b class="dn">(reading ${age} min old)</b>` : ''}. Sells and stops never pause; new buys are deferred (re-checked fresh, never queued) only at the highest level.`;
}

// ---------- FOMO picks (owner Dec 6 9:30 PM CT): PAPER ONLY. Top 5 hot coins + pretend $10 trades using our momentum exits. ----------
async function loadFomo() {
  const F = await fromServer('audit-data/fomo2.json'), box = $('fomoBox'); if (!box) return;
  if (!F || !F.picks) { box.innerHTML = '<div class="empty">Loading (the server updates this every 15 seconds).</div>'; return; }
  const S = F.summary || {}, pc = v => v == null ? '-' : (v >= 0 ? '+' : '') + v + '%', k = v => v == null || !isFinite(v) ? '-' : v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : '$' + Math.round(v / 1e3) + 'K';
  const SB = F.b?.summary;
  if ($('fomoNote')) $('fomoNote').textContent = `Paper: ${S.n || 0} closed, ${S.wins || 0} wins, ${S.usd >= 0 ? '+' : ''}$${(S.usd || 0).toFixed(2)} on pretend $10 trades.` + (SB ? ` Keep-half version: ${SB.n || 0} closed, ${SB.usd >= 0 ? '+' : ''}$${(SB.usd || 0).toFixed(2)}.` : '') + (F.scaleSummary ? ` Since the scale-in switch (Dec 7 5:50 PM CT, $3 then +$7 if up at 10 min): ${F.scaleSummary.n || 0} closed, ${F.scaleSummary.usd >= 0 ? '+' : ''}$${(F.scaleSummary.usd || 0).toFixed(2)}.` : '') + ' No real money.';
  const open = Object.values(F.open || {});
  box.innerHTML = `<p class="note" style="margin:0 0 6px">Paper only: nothing here buys or sells. Searches ${F.scanned || 0} hot coins every minute (skips coins our bots already watch), ${F.passed || 0} pass right now. Buys when up 5%+ in 5 min and not down on the hour, with $5K+ traded, buyers ahead and FOMO score 50+; safety: mint and freeze off, no copycat, liquidity $10K+, 100+ holders. Buys $3 first and adds $7 only if the coin is up at the 10-minute check (older trades were a flat $10). Sells: stop -18%, below the buy price at 10 min, break-even after +15%, half at +100%, 25% trail after +30%, minus 3% costs. A coin that lost once is never bought again.</p>`
    + '<h3 class="hs">TOP 5 NOW</h3>' + (F.picks.length ? F.picks.map(p => `<div class="hrow"><b>${esc(p.symbol)}</b> <span class="sub">${k(p.mcap)} MC · 5m ${pc(p.ch5m)} · 1h ${pc(p.ch1h)} · buyers ${p.sellVol ? (p.buyVol / p.sellVol).toFixed(1) + 'x' : '-'} · liq ${k(p.liq)} · ${p.holders ?? '-'} holders${p.ageHours != null ? ' · ' + (p.ageHours < 1 ? Math.round(p.ageHours * 60) + ' min old' : Math.round(p.ageHours) + ' h old') : ''}</span>${p.liveBlocks?.length ? `<div class="sub">Live bots would skip: ${esc(p.liveBlocks.join(', '))}</div>` : ''}</div>`).join('') : '<div class="empty">No hot coin passes the FOMO rules right now.</div>')
    + (open.length ? '<h3 class="hs">PAPER TRADES OPEN</h3>' + open.map(p => `<div class="hrow"><b>${esc(p.symbol)}</b> <span class="sub">bought at ${k(p.mcap)} MC · now ${pc(p.lastPx ? +((p.lastPx / p.entry - 1) * 100).toFixed(1) : null)} · best ${pc(+((p.peak / p.entry - 1) * 100).toFixed(1))}</span></div>`).join('') : '')
    + ((F.closed || []).length ? '<h3 class="hs">PAPER RESULTS</h3>' + F.closed.slice(0, 15).map(c => `<div class="hrow"><b class="${c.pct > 0 ? 'up' : 'dn'}">${esc(c.symbol)} ${pc(c.pct)} (${c.usd >= 0 ? '+' : ''}$${c.usd.toFixed(2)})</b> <span class="sub">bought at ${k(c.mcap)} MC · ${c.heldMin} min · best ${pc(c.mfe)} · ${esc(c.why)}</span></div>`).join('') : '');
}
