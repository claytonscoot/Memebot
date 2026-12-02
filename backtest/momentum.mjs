// Momentum backtest on the safety-screened coins from scan.json. Read-only, no trades.
// Entry: price up ENTRY_MIN..ENTRY_MAX over the last hour and the last 5-min candle closed green.
// Exit: trailing stop TRAIL below the highest price since entry (also the initial stop). No time limit.
// Costs: Jupiter API route, ~0.3% slippage per side, $0.02 network per side. Fills at next candle open.
import fs from 'node:fs';
const GT = 'https://api.geckoterminal.com/api/v2';
const [, , SCAN = 'scan.json', OUT = 'momentum.json'] = process.argv;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status === 429) { await sleep(8000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); }
    catch (e) { if (i === tries - 1) throw e; await sleep(2000); }
  }
  throw new Error('rate limited');
}
const coins = JSON.parse(fs.readFileSync(SCAN, 'utf8')).coins;
const cupCount = {};
const SIZE = Number(process.env.SIZE || 5), NET = 0.04, RENT = 0.30, HOUR = 12;
const MODE = {jupiter: 0, phantom: 0.0085}; // swap fee per side
let FEE = 0; // set per mode below
// cost per side = swap fee + 0.3% slippage + price impact from pool liquidity
const side = liq => FEE + 0.003 + SIZE / (Math.max(liq || 0, 5000) / 2 + SIZE);
const RULES = [];
for (const [lo, hi] of [[0.05, 0.15], [0.05, 0.10], [0.10, 0.20], [0.15, 0.30]]) for (const trail of [0.1, 0.15, 0.2, 0.25]) for (const tp of [0, 0.3, 0.5, 1.0]) RULES.push({lo, hi, trail, tp}); // all TPs >= 30%, far above the ~1-3% round trip
for (const W of [48, 96]) for (const trail of [0.1, 0.15, 0.2]) for (const tp of [0, 0.3, 0.5]) RULES.push({kind: 'cup', W, trail, tp});
const label = r => r.kind === 'cup' ? `cup-and-handle breakout (${r.W / 12}h cup), trail ${r.trail * 100}%` + (r.tp ? `, take profit +${r.tp * 100}%` : ', no take profit') : `enter after +${r.lo * 100}–${r.hi * 100}% in 1h, trail ${r.trail * 100}%` + (r.tp ? `, take profit +${r.tp * 100}%` : ', no take profit');
// Cup and handle, judged at candle k (signal acts on the next candle's open):
// cup = W candles before the handle: left rim high, a rounded dip 12-50% deep in the middle, right side back within 8% of the rim.
// handle = last 6-12 candles: a shallow pullback (2% to a third of the cup depth) that stays in the upper half of the cup.
// breakout = candle k closes above the handle high and the rim, on volume above 1.5x the handle's average.
function cup(c, k, W) {
  for (const H of [6, 12]) {
    const hs = k - H, cs = hs - W; if (cs < 0) continue;
    const cupC = c.slice(cs, hs), hand = c.slice(hs, k);
    const third = Math.floor(W / 3);
    const left = Math.max(...cupC.slice(0, third).map(x => x.h));
    const bottom = Math.min(...cupC.slice(third, 2 * third).map(x => x.l));
    const right = Math.max(...cupC.slice(2 * third).map(x => x.h));
    const depth = (left - bottom) / left;
    if (depth < 0.12 || depth > 0.5 || right < left * 0.92) continue;
    // rounded, not V: the lowest third should hold the cup's low and the edges should not
    if (Math.min(...cupC.slice(0, third).map(x => x.l)) < bottom * 1.03 || Math.min(...cupC.slice(2 * third).map(x => x.l)) < bottom * 1.03) continue;
    const hHigh = Math.max(...hand.map(x => x.h)), hLow = Math.min(...hand.map(x => x.l));
    const pull = (hHigh - hLow) / hHigh;
    if (pull < 0.02 || pull > depth / 3 || hLow < bottom + (left - bottom) / 2) continue;
    const vAvg = hand.reduce((a, x) => a + (x.v || 0), 0) / H;
    const b = c[k];
    if (b.c > hHigh && b.c > left && (b.v || 0) > 1.5 * vAvg && vAvg > 0) return true;
  }
  return false;
}
function run(c, r, from, to, liq) {
  const SIDE = side(liq);
  let pos = null, wait = 0; const tr = [], days = {};
  for (let i = Math.max(from, HOUR + 1, r.kind === 'cup' ? r.W + 14 : 0); i < to; i++) {
    const x = c[i];
    if (pos) {
      pos.peak = Math.max(pos.peak, x.h);
      const stop = pos.peak * (1 - r.trail), tp = r.tp ? pos.entry * (1 + r.tp) : Infinity;
      let exit = 0;
      if (x.l <= stop) exit = Math.min(stop, x.o) * 0.99; // stops slip 1% more
      else if (x.h >= tp) exit = Math.max(tp, x.o);
      if (exit) { const p = SIZE * (1 - SIDE) / pos.entry * exit * (1 - SIDE) - SIZE - 2 * NET; tr.push(p); const d = new Date(x.t * 1000).toISOString().slice(0, 10); days[d] = (days[d] || 0) + p; pos = null; wait = i + 6; }
      continue;
    }
    if (i < wait) continue;
    if (r.kind === 'cup') { if (i > r.W + 13 && cup(c, i - 1, r.W)) pos = {entry: x.o, peak: x.o}; continue; }
    const prev = c[i - 1], ch = prev.c / c[i - 1 - HOUR].c - 1;
    if (ch >= r.lo && ch <= r.hi && prev.c > prev.o) pos = {entry: x.o, peak: x.o};
  }
  if (pos) tr.push(SIZE * (1 - SIDE) / pos.entry * c[to - 1].c * (1 - SIDE) - SIZE - 2 * NET);
  if (tr.length) tr[0] -= RENT; // one-time token account on the first buy of each coin
  let eq = 0, peak = 0, dd = 0; for (const t of tr) { eq += t; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return {pnl: tr.reduce((a, b) => a + b, 0), n: tr.length, w: tr.filter(t => t > 0).length, worst: Math.min(0, ...tr), dd, days};
}
const data = [];
for (const k of coins) {
  try {
    const p = await j(`${GT}/networks/solana/tokens/${k.mint}/pools?page=1`); await sleep(2200);
    const addr = p.data?.[0]?.attributes?.address; if (!addr) continue;
    let raw = [], before = null;
    for (let pg = 0; pg < 3; pg++) {
      const d = await j(`${GT}/networks/solana/pools/${addr}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base` + (before ? `&before_timestamp=${before}` : ''));
      const l = d.data?.attributes?.ohlcv_list || []; if (!l.length) break; raw.push(...l); before = l.at(-1)[0]; await sleep(2200); if (l.length < 1000) break;
    }
    const c = [...new Map(raw.map(x => [x[0], x])).values()].sort((a, b) => a[0] - b[0]).map(([t, o, h, l, cl, v]) => ({t, o, h, l, c: cl, v}));
    if (c.length > 600) { data.push({symbol: k.symbol, mint: k.mint, liq: k.liq, c}); console.log('got', k.symbol, c.length); }
  } catch (e) { console.log('fail', k.symbol, e.message); }
}
const out = {at: new Date().toISOString(), size: SIZE, costs: 'swap fee (0 Jupiter or 0.85% Phantom) + 0.3% slippage + pool price impact per side, $0.04 network per swap, $0.30 rent per coin', modes: {}};
for (const [m, f] of Object.entries(MODE)) {
FEE = f;
// per rule: pooled across all coins, first half (pick) vs second half (test)
const res = RULES.map(r => {
  let a = {pnl: 0, n: 0, w: 0}, b = {pnl: 0, n: 0, w: 0}, worst = 0, maxDD = 0, losingCoins = 0; const days = {};
  const per = [];
  for (const d of data) {
    const h = Math.floor(d.c.length / 2), x = run(d.c, r, 0, h, d.liq), y = run(d.c, r, h, d.c.length, d.liq);
    for (const k of ['pnl', 'n', 'w']) { a[k] += x[k]; b[k] += y[k]; }
    const all = run(d.c, r, 0, d.c.length, d.liq); worst = Math.min(worst, all.worst); maxDD = Math.max(maxDD, all.dd); if (all.pnl < 0) losingCoins++; for (const [d, v] of Object.entries(all.days)) days[d] = (days[d] || 0) + v;
    per.push({symbol: d.symbol, first: +x.pnl.toFixed(2), second: +y.pnl.toFixed(2), trades: x.n + y.n});
  }
  const dv = Object.values(days), nDays = Math.max(1, ...data.map(d => d.c.length / 288));
  return {rule: label(r), perDayAvg: +(dv.reduce((x, y) => x + y, 0) / nDays).toFixed(2), worstDay: +Math.min(0, ...dv).toFixed(2), bestDay: +Math.max(0, ...dv).toFixed(2), worstTrade: +worst.toFixed(2), worstCoinDrawdown: +maxDD.toFixed(2), losingCoins, first: {pnl: +a.pnl.toFixed(2), trades: a.n, wins: a.w}, second: {pnl: +b.pnl.toFixed(2), trades: b.n, wins: b.w}, per};
});
// rank: positive in both halves first, then smallest drawdown, then total
const both = r => r.first.pnl > 0 && r.second.pnl > 0;
const enough = r => (r.first.trades + r.second.trades) >= 5;
res.sort((x, y) => (both(y) - both(x)) || (enough(y) - enough(x)) || (x.worstCoinDrawdown - y.worstCoinDrawdown) || ((y.first.pnl + y.second.pnl) - (x.first.pnl + x.second.pnl)));
const pick = [...res].sort((x, y) => y.first.pnl - x.first.pnl)[0];
const one = {at: new Date().toISOString(), coins: data.map(d => d.symbol), days: data.map(d => +(d.c.length / 288).toFixed(1)), size: SIZE, results: res,
  pickedOnFirstHalf: pick.rule, itsSecondHalf: pick.second, positiveBothHalves: res.filter(r => r.first.pnl > 0 && r.second.pnl > 0).map(r => r.rule)};
out.modes[m] = one;
console.log(m);
}
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
