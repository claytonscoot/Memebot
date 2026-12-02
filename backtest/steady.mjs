// Backtest: "buy the dip with a limit order, sell 30-50% higher, hard stop below" on one coin.
// Uses only public price data. No wallet, no trades.
import fs from 'node:fs';
const JUP = 'https://lite-api.jup.ag', GT = 'https://api.geckoterminal.com/api/v2', DEX = 'https://api.dexscreener.com';
const QUERY = process.env.QUERY || 'steady';
const OUT = process.argv[2] || 'results.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {headers: {accept: 'application/json'}});
      if (r.status === 429) { await sleep(6000); continue; }
      if (!r.ok) throw new Error(r.status + ' ' + url);
      return await r.json();
    } catch (e) { if (i === tries - 1) throw e; await sleep(2000); }
  }
  throw new Error('rate limited ' + url);
}
const out = {query: QUERY, at: new Date().toISOString()};
const done = () => { fs.writeFileSync(OUT, JSON.stringify(out, null, 1)); process.exit(0); };

// 1. find the coin
try {
  const found = await j(JUP + '/tokens/v2/search?query=' + encodeURIComponent(QUERY));
  out.candidates = (found || []).slice(0, 15).map(t => ({mint: t.id, symbol: t.symbol, name: t.name, mcap: t.mcap, liq: t.liquidity, holders: t.holderCount, created: t.firstPool?.createdAt || t.createdAt, verified: t.isVerified, price: t.usdPrice}));
} catch (e) { out.searchErr = e.message; out.candidates = []; }
const pick = process.env.MINT ? (out.candidates.find(c => c.mint === process.env.MINT) || {mint: process.env.MINT}) :
  out.candidates.filter(c => String(c.symbol).toUpperCase() === QUERY.toUpperCase())
    .filter(c => !process.env.PRICE_HINT || (c.price > process.env.PRICE_HINT / 3 && c.price < process.env.PRICE_HINT * 3))
    .sort((a, b) => (b.liq || 0) - (a.liq || 0))[0];
if (!pick) { out.error = 'no coin with that ticker'; done(); }
out.pick = pick;
const supply = pick.mcap && pick.price ? pick.mcap / pick.price : null;

// 2. main pool
let pool = null;
try { const p = await j(`${GT}/networks/solana/tokens/${pick.mint}/pools?page=1`); pool = p.data?.[0]?.attributes?.address; out.poolSrc = 'gecko'; } catch (e) { out.gtErr = e.message; }
if (!pool) { try { const p = await j(`${DEX}/token-pairs/v1/solana/${pick.mint}`); pool = p.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0]?.pairAddress; out.poolSrc = 'dex'; } catch (e) { out.dexErr = e.message; } }
out.pool = pool;
if (!pool) { out.error = 'no pool found'; done(); }

// 3. 5-minute candles, as far back as available (up to ~3 weeks)
let raw = [], before = null;
for (let page = 0; page < 6; page++) {
  const u = `${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base` + (before ? `&before_timestamp=${before}` : '');
  let d; try { d = await j(u); } catch (e) { out.ohlcvErr = e.message; break; }
  const list = d.data?.attributes?.ohlcv_list || [];
  if (!list.length) break;
  raw.push(...list); before = list[list.length - 1][0];
  if (list.length < 1000) break;
  await sleep(2500);
}
const candles = [...new Map(raw.map(c => [c[0], c])).values()].sort((a, b) => a[0] - b[0]).map(([t, o, h, l, c, v]) => ({t: t * 1000, o, h, l, c, v}));
out.candles = candles.length;
if (candles.length < 400) { out.error = 'not enough price history'; done(); }
out.from = new Date(candles[0].t).toISOString(); out.to = new Date(candles.at(-1).t).toISOString();
const mc = p => supply ? Math.round(p * supply) : null;
out.mcapHigh = mc(Math.max(...candles.map(c => c.h))); out.mcapLow = mc(Math.min(...candles.map(c => c.l)));
out.mcapNow = mc(candles.at(-1).c); out.mcapStart = mc(candles[0].o);

// 4. simulate. $20 per trade, ~0.5% fee+slippage each side, $0.02 network fee each side,
//    stops fill worse (gaps + panic): extra 3% below the stop price.
const SIZE = 20, SIDE = 0.005, NET = 0.02, STOP_SLIP = 0.03, DAY = 288;
function run(cands, rule) {
  let pos = null, wait = 0;
  const trades = [];
  for (let i = DAY; i < cands.length; i++) {
    const c = cands[i];
    if (!pos) {
      if (c.t < wait) continue;
      let lim;
      if (rule.kind === 'dip') { let hi = 0; for (let k = i - DAY; k < i; k++) hi = Math.max(hi, cands[k].h); lim = hi * (1 - rule.dip); }
      else lim = rule.level / supply;
      if (c.l <= lim) pos = {entry: Math.min(lim, c.o), at: c.t};
      continue;
    }
    const tp = pos.entry * (1 + rule.tp), sl = rule.sl ? pos.entry * (1 - rule.sl) : 0;
    let exit = 0, why = '';
    if (sl && c.l <= sl) { exit = Math.min(sl, c.o) * (1 - STOP_SLIP); why = 'stop'; }
    else if (c.h >= tp) { exit = Math.max(tp, c.o); why = 'tp'; }
    if (exit) {
      const back = SIZE * (1 - SIDE) / pos.entry * exit * (1 - SIDE);
      trades.push({in: new Date(pos.at).toISOString(), out: new Date(c.t).toISOString(), why, pnl: +(back - SIZE - 2 * NET).toFixed(2), entryMcap: mc(pos.entry)});
      pos = null; wait = c.t + 60 * 60e3; // wait an hour before buying again
    }
  }
  const openPnl = pos ? SIZE * (1 - SIDE) / pos.entry * cands.at(-1).c * (1 - SIDE) - SIZE - 2 * NET : 0;
  const pnl = trades.reduce((a, t) => a + t.pnl, 0);
  return {trades: trades.length, wins: trades.filter(t => t.pnl > 0).length, stops: trades.filter(t => t.why === 'stop').length,
    pnl: +pnl.toFixed(2), openPnl: +openPnl.toFixed(2), holdingNow: pos ? {since: new Date(pos.at).toISOString(), entryMcap: mc(pos.entry)} : null, list: trades};
}
const half = Math.floor(candles.length / 2);
const res = [];
for (const dip of [0.3, 0.4, 0.5, 0.6]) for (const tp of [0.3, 0.4, 0.5]) for (const sl of [0.15, 0.2, 0.25, 0]) {
  const rule = {kind: 'dip', dip, tp, sl};
  const all = run(candles, rule), a = run(candles.slice(0, half), rule), b = run(candles.slice(half - DAY), rule);
  res.push({rule: `buy ${dip * 100}% below 24h high, sell +${tp * 100}%, stop ${sl ? '-' + sl * 100 + '%' : 'none'}`, ...all, total: +(all.pnl + all.openPnl).toFixed(2), firstHalf: +(a.pnl + a.openPnl).toFixed(2), secondHalf: +(b.pnl + b.openPnl).toFixed(2), list: all.list.slice(-15)});
}
if (supply) for (const level of [80e3, 100e3, 120e3, 150e3, 200e3, 300e3]) for (const tp of [0.3, 0.5]) for (const sl of [0.2, 0]) {
  const all = run(candles, {kind: 'level', level, tp, sl});
  res.push({rule: `buy at $${level / 1000}K market cap, sell +${tp * 100}%, stop ${sl ? '-' + sl * 100 + '%' : 'none'}`, ...all, total: +(all.pnl + all.openPnl).toFixed(2), list: all.list.slice(-15)});
}
out.results = res.sort((x, y) => y.total - x.total);
out.holdPnl = +(SIZE * (1 - SIDE) / candles[0].o * candles.at(-1).c * (1 - SIDE) - SIZE).toFixed(2);
// daily highs and lows in market cap, to see the pump-and-dump pattern
const days = {};
for (const c of candles) { const d = new Date(c.t).toISOString().slice(0, 10); const x = days[d] ||= {hi: 0, lo: Infinity}; x.hi = Math.max(x.hi, c.h); x.lo = Math.min(x.lo, c.l); }
out.daily = Object.entries(days).map(([d, x]) => ({d, hi: mc(x.hi), lo: mc(x.lo)}));
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
console.log(JSON.stringify({pick, candles: out.candles, from: out.from, to: out.to, top: res.slice(0, 5).map(r => [r.rule, r.trades, r.total])}, null, 1));
