// Hourly TAG-pattern scan + PAPER trades (dbo-v1). Runs on GitHub Actions (GeckoTerminal refuses the Render server).
// Nothing here touches a wallet. State: dbo-<net>.json (kept on branch dbo-data-<net>). node dbopaper.mjs <stateFile>
import fs from 'fs';
import {dboSignal, dboParams, dboExit, toH4, DBO_VERSION, qbbSignal, QBB} from '../../bot/dbo.mjs';
const NET = process.env.NET || 'solana', FILE = process.argv[2] || `dbo-${NET}.json`;
const MINMC = +(process.env.DBO_MINMC || 10e6), SIZE = 20, RT = 0.015, CAP = +(process.env.DBO_CAP || 0.25), FLAT = process.env.DBO_FLAT === '1', MAXC = +(process.env.DBO_MAXC || 220);
// Exits tested side by side on the same paper trades (Base backtest Dec 11: j and tp30 +$0.9-1.0/trade at a -25% stop; own ~0)
const EXITS = {j: {tp1: .15, tp1Frac: 1/3, beAt: .10, be: .015, trailFrom: .15, trail: .12},  // third at +15%, 12% trail (bot's usual)
               tp30: {beAt: .15, be: .015, tpAll: .30},                                         // sell all at +30%
               own: {halfAt: .07, resK: .97, beAt: .07, be: .015, trailFrom: .25, trail: .20}}; // owner's TAG exit: half at +7%, rest under old ceiling
const PAPER_TF = (process.env.DBO_TF || 'day').split(','); // 4h/1h lost in the backtest: watch-only
const sl = ms => new Promise(r => setTimeout(r, ms));
const GT = `https://api.geckoterminal.com/api/v2/networks/${NET}/`, J = 'https://lite-api.jup.ag/tokens/v2/';
let last = 0; async function gt(p) { for (let k = 0; k < 5; k++) { const w = last + 2200 - Date.now(); if (w > 0) await sl(w); last = Date.now(); try { const r = await fetch(GT + p); if (r.status === 429) { await sl(15000); continue; } if (!r.ok) return null; return await r.json(); } catch (e) { await sl(3000); } } return null; }
const rows = c => (c || []).map(([t, o, h, l, cl, v]) => ({t: +t, o: +o, h: +h, l: +l, c: +cl, v: +v})).sort((a, b) => a.t - b.t);
let S = {v: DBO_VERSION, net: NET, open: [], closed: [], signals: [], pools: {}, scans: []};
try { S = {...S, ...JSON.parse(fs.readFileSync(FILE, 'utf8'))}; } catch (e) {}
const t0 = Date.now();
// 1) candidates: $10M+ trending / top traded
const C = new Map();
const SKIP = /^(W?SOL|USDC|USDT|USDS|PYUSD|JUP|RAY|JTO|PYTH|\w*SOL|WBTC|CBBTC|WETH|ETH|BTC|ORCA|HNT|RENDER|W|USD1|USDG|EURC|JLP|TRX|SUI|XRP|DAI|USDBC|CBETH|WSTETH|WEETH|AERO|EZETH|LBTC|TBTC|RETH|GHO|MORPHO|WELL|WBNB|BNB|BTCB|CAKE|BUSD|FDUSD|USD1|XAUT|SOLVBTC|SLISBNB|ASBNB|STONE)$/i;
if (NET === 'solana') for (const l of ['toptrending/1h', 'toptrending/6h', 'toptrending/24h', 'toptraded/1h', 'toptraded/24h', 'toporganicscore/24h']) {
  try { const a = await (await fetch(J + l + '?limit=100')).json(); for (const t of a || []) { const au = t.audit || {}; if (SKIP.test(t.symbol || '') || !((t.mcap || 0) >= MINMC)) continue;
    C.set(t.id, {mint: t.id, sym: t.symbol, mc: t.mcap, price: t.usdPrice, liq: t.liquidity, safe: au.mintAuthorityDisabled === true && au.freezeAuthorityDisabled === true && !au.isSus, ch1h: t.stats1h?.priceChange, ch24h: t.stats24h?.priceChange}); } } catch (e) {} await sl(1200); }
else for (const q of ['trending_pools?duration=24h', 'trending_pools?duration=6h', 'trending_pools?duration=1h', 'pools?sort=h24_volume_usd_desc']) for (let p = 1; p <= 4; p++) {
  const j = await gt(q + (q.includes('?') ? '&' : '?') + 'page=' + p);
  for (const x of j?.data || []) { const a = x.attributes, id = x.relationships?.base_token?.data?.id?.replace(NET + '_', ''), sym = (a.name || '').split(' / ')[0], mc = +a.market_cap_usd || +a.fdv_usd || 0;
    if (!id || SKIP.test(sym) || mc < MINMC) continue; const cur = C.get(id); if (!cur || +a.reserve_in_usd > cur.liq) { C.set(id, {mint: id, sym, mc, price: +a.base_token_price_usd, liq: +a.reserve_in_usd, safe: null, ch1h: +a.price_change_percentage?.h1, ch24h: +a.price_change_percentage?.h24}); S.pools[id] = a.address; } } }
const cand = [...C.values()].sort((a, b) => b.mc - a.mc).slice(0, MAXC);
for (const o of S.open) if (!C.has(o.mint)) cand.push({mint: o.mint, sym: o.sym, onlyOpen: true});
const now = Date.now() / 1000, hits = [];
for (const c of cand) {
  let pool = S.pools[c.mint]; if (!pool) { const p = await gt(`tokens/${c.mint}/pools?page=1`); pool = p?.data?.[0]?.attributes?.address; if (pool) S.pools[c.mint] = pool; }
  if (!pool) continue;
  const H = rows((await gt(`pools/${pool}/ohlcv/hour?limit=1000&currency=usd&token=base`))?.data?.attributes?.ohlcv_list);
  // 2) manage open paper trades on this coin (hourly bars after entry; the forming hour is skipped)
  for (const o of S.open.filter(o => o.mint === c.mint)) {
    const bars = H.filter(b => b.t > o.entryT && b.t + 3600 <= now);
    for (const [k, X] of Object.entries({...EXITS, tr20: {beAt: .15, be: .015, trailFrom: .15, trail: .20}})) { if (!o.x[k] || o.x[k].done) continue; const e = dboExit(o.entry, o.stop, bars, X, o.res);
      o.x[k] = {done: !e.open, ret: +(e.ret - (e.open ? 0 : RT)).toFixed(4), ev: e.ev}; }
    o.lastPx = H.length ? H[H.length - 1].c : o.lastPx;
  }
  if (c.onlyOpen || !(c.price > 0)) continue;
  // qbb-v1 paper: quiet base -> volume breakout on the last closed hours (entry = next hour's open), stop 3% under the base
  // high, 20% trail once +15%. Entry price comes from the candle, so a 2-hour scan cadence does not change the result.
  for (let i = Math.max(1, H.length - 4); i < H.length - 1; i++) {
    if (H[i].t + 3600 > now) continue; const s = qbbSignal(H, i, c.mc / c.price, QBB); if (!s) continue;
    const key = `${c.mint}:qbb:${H[i].t}`; if (S.signals.some(x => x.key === key)) continue;
    const sig = {key, at: Math.round(now), net: NET, tf: 'qbb', sym: c.sym, mint: c.mint, candleT: H[i].t, mcM: +(s.mc / 1e6).toFixed(1), volX: Math.round(s.volX), baseM: [+(s.bLo * c.mc / c.price / 1e6).toFixed(1), +(s.bHi * c.mc / c.price / 1e6).toFixed(1)], safe: c.safe, liq: Math.round(c.liq || 0)};
    S.signals.push(sig); hits.push(sig);
    if (S.open.some(o => o.mint === c.mint)) { sig.skip = 'already in a paper trade'; continue; }
    if (c.safe === false) { sig.skip = 'rug check failed'; continue; }
    const entry = H[i + 1].o, stop = Math.min(s.bHi * 0.97, entry * 0.97);
    S.open.push({id: key, net: NET, tf: 'qbb', sym: c.sym, mint: c.mint, entryT: H[i + 1].t - 1, entry, mcM: +(entry * c.mc / c.price / 1e6).toFixed(1), stop, stopPct: +(100 * (stop / entry - 1)).toFixed(1), res: null, size: SIZE,
      x: {tr20: {done: false}}});
  }
  const D = rows((await gt(`pools/${pool}/ohlcv/day?limit=120&currency=usd&token=base`))?.data?.attributes?.ohlcv_list);
  const supply = c.mc / c.price;
  for (const [tf, R] of [['day', D], ['h4', toH4(H)], ['h1', H]]) {
    const i = R.length - 2; if (i < 1) continue; // last CLOSED candle
    const s = dboSignal(R, i, supply, dboParams(tf, {minMc: MINMC})); if (!s) continue;
    const key = `${c.mint}:${tf}:${R[i].t}`; if (S.signals.some(x => x.key === key)) continue;
    const sig = {key, at: Math.round(now), net: NET, tf, sym: c.sym, mint: c.mint, candleT: R[i].t, mcM: +(s.mc / 1e6).toFixed(1), dayUp: +(100 * s.dayUp).toFixed(1), volX: +(s.volX || 0).toFixed(1), base: s.dbl ? 'double bottom' : 'higher lows', resM: s.res ? +(s.res * supply / 1e6).toFixed(1) : null, safe: c.safe, liq: Math.round(c.liq || 0)};
    if (tf === 'day') { sig.close = s.close; sig.stopPx = FLAT ? s.close * (1 - CAP) : Math.max(s.supportLow * 0.98, s.close * (1 - CAP)); }
    S.signals.push(sig); hits.push(sig);
    if (!PAPER_TF.includes(tf)) { sig.skip = 'watch only (' + tf + ' chart lost in the backtest)'; continue; }
    if (S.open.some(o => o.mint === c.mint)) { sig.skip = 'already in a paper trade'; continue; }
    if (c.safe === false) { sig.skip = 'rug check failed (mint/freeze on or flagged)'; continue; }
    const entry = H[H.length - 1].c, stop = FLAT ? entry * (1 - CAP) : Math.max(s.supportLow * 0.98, entry * (1 - CAP));
    if (!(stop < entry)) { sig.skip = 'price already under support'; continue; }
    S.open.push({id: key, net: NET, tf, sym: c.sym, mint: c.mint, entryT: H[H.length - 1].t, entry, mcM: sig.mcM, stop, stopPct: +(100 * (stop / entry - 1)).toFixed(1), res: s.res, resM: sig.resM, size: SIZE, x: Object.fromEntries(Object.keys(EXITS).map(k => [k, {done: false}]))});
  }
}
// 3) close trades whose every exit version is done
for (const o of [...S.open]) if (Object.values(o.x).every(x => x.done)) { S.open = S.open.filter(z => z !== o); S.closed.push({...o, closedAt: Math.round(now)}); }
const tot = k => { const cl = S.closed.map(o => o.x[k]).filter(Boolean); return {n: cl.length, wins: cl.filter(x => x.ret > 0).length, usd: +cl.reduce((s, x) => s + SIZE * x.ret, 0).toFixed(2)}; };
S.summary = {...Object.fromEntries(Object.keys(EXITS).map(k => [k, tot(k)])), qbb_tr20: tot('tr20'), open: S.open.length, cost: RT, size: SIZE};
S.scans = [...S.scans.slice(-200), {at: Math.round(now), coins: cand.length, hits: hits.length, sec: Math.round((Date.now() - t0) / 1000)}];
S.signals = S.signals.slice(-2000); S.updated = Date.now();
fs.writeFileSync(FILE, JSON.stringify(S));
// Real-money feed (owner Dec 11 5:47 PM CT "Activate that now" / "Yes"): fresh DAILY signals the live server may buy.
// Valid 12 h after the daily close; the server buys only while price <= close x1.10 and every safety gate passes.
const fresh = S.signals.filter(x => x.tf === 'day' && x.safe === true && x.close > 0 && now < x.candleT + 86400 + 12 * 3600)
  .map(x => ({v: 'dbo-live-v1', mint: x.mint, sym: x.sym, candleT: x.candleT, closeAt: x.candleT + 86400, validUntil: x.candleT + 86400 + 12 * 3600, close: x.close, maxEntry: x.close * 1.10, stopPx: x.stopPx, stopPct: +(100 * (x.stopPx / x.close - 1)).toFixed(1), tpAll: 0.30, beAt: 0.15, be: 0.015, mcM: x.mcM, base: x.base, volX: x.volX}));
fs.writeFileSync(`dbo-signals-${NET}.json`, JSON.stringify({v: 'dbo-live-v1', at: Date.now(), net: NET, signals: fresh}));
console.log('SCAN', NET, 'coins', cand.length, 'new signals', hits.length, 'open', S.open.length, 'closed', S.closed.length, JSON.stringify(S.summary));
for (const h of hits) console.log('SIGNAL', JSON.stringify(h));
