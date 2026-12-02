// JOB-only trailing stop comparison. Read-only price data. No wallet, no trades.
import fs from 'node:fs';
const GT = 'https://api.geckoterminal.com/api/v2', MINT = '9Pq7aLAbhDG2tTnS22cm6kuysZVcZpLFE368HWuypump';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(u) { for (let i = 0; i < 5; i++) { try { const r = await fetch(u); if (r.status === 429) { await sleep(8000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); } catch (e) { if (i === 4) throw e; await sleep(2000); } } }
const p = await j(`${GT}/networks/solana/tokens/${MINT}/pools?page=1`); const a = p.data[0].attributes; const addr = a.address, liq = +a.reserve_in_usd;
let raw = [], before = null;
for (let pg = 0; pg < 4; pg++) { await sleep(2200); const d = await j(`${GT}/networks/solana/pools/${addr}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base` + (before ? `&before_timestamp=${before}` : '')); const l = d.data?.attributes?.ohlcv_list || []; if (!l.length) break; raw.push(...l); before = l.at(-1)[0]; if (l.length < 1000) break; }
const c = [...new Map(raw.map(x => [x[0], x])).values()].sort((x, y) => x[0] - y[0]).map(([t, o, h, l, cl]) => ({t, o, h, l, c: cl}));
const SIZE = 18, NET = 0.04, DAY = 288, SIDE = 0.003 + SIZE / (Math.max(liq, 5000) / 2 + SIZE);
// 1h ATR over the last 14 hourly bars, built from 5-min candles
const atr = i => { let s = 0, n = 0; for (let h = 0; h < 14; h++) { const e = i - h * 12, b = e - 12; if (b < 1) break; let hi = 0, lo = Infinity; for (let k = b; k < e; k++) { hi = Math.max(hi, c[k].h); lo = Math.min(lo, c[k].l); } const pc = c[b - 1].c; s += Math.max(hi - lo, Math.abs(hi - pc), Math.abs(lo - pc)); n++; } return n ? s / n : 0; };
const V = {
  'a) baseline: sell +30%, stop -20%, no trail': {tp: 0.3},
  'live now: sell +30%, stop -20%, trail 20% after +20%': {tp: 0.3, trail: 0.2, arm: 0.2},
  'b) no take-profit, trail 20% after +20%': {trail: 0.2, arm: 0.2},
  'c) no take-profit, trail 25% after +30%': {trail: 0.25, arm: 0.3},
  'd) sell +50%, trail 20% after +20%': {tp: 0.5, trail: 0.2, arm: 0.2},
  'e1) no take-profit, trail 2x 1h ATR': {atr: 2},
  'e2) no take-profit, trail 3x 1h ATR': {atr: 3},
};
function run(v, from, to) {
  let pos = null, wait = 0; const tr = [];
  for (let i = Math.max(from, DAY); i < to; i++) {
    const x = c[i];
    if (pos) {
      const hard = pos.entry * 0.8; let stop = hard;
      if (v.trail && pos.peak >= pos.entry * (1 + v.arm)) stop = Math.max(stop, pos.peak * (1 - v.trail));
      if (v.atr) stop = Math.max(stop, pos.peak - v.atr * pos.atr);
      const tp = v.tp ? pos.entry * (1 + v.tp) : Infinity;
      let ex = 0; if (x.l <= stop) ex = Math.min(stop, x.o) * 0.99; else if (x.h >= tp) ex = Math.max(tp, x.o);
      if (ex) { tr.push(SIZE * (1 - SIDE) / pos.entry * ex * (1 - SIDE) - SIZE - 2 * NET); pos = null; wait = x.t + 3600; continue; }
      pos.peak = Math.max(pos.peak, x.h); // peak updates after this candle's stop check
      continue;
    }
    if (x.t < wait) continue;
    let hi = 0; for (let k = i - DAY; k < i; k++) hi = Math.max(hi, c[k].h);
    const lim = hi * 0.7;
    if (x.l <= lim) { const e = Math.min(lim, x.o); pos = {entry: e, peak: e, atr: atr(i)}; }
  }
  if (pos) tr.push(SIZE * (1 - SIDE) / pos.entry * c[to - 1].c * (1 - SIDE) - SIZE - 2 * NET);
  const r = v => +v.toFixed(2);
  return {pnl: r(tr.reduce((s, t) => s + t, 0)), trades: tr.length, wins: tr.filter(t => t > 0).length, worst: r(Math.min(0, ...tr)), best: r(Math.max(0, ...tr)), openAtEnd: !!pos};
}
const h = Math.floor(c.length / 2);
const out = {at: new Date().toISOString(), liq: Math.round(liq), days: +(c.length / DAY).toFixed(1), from: new Date(c[0].t * 1000).toISOString(), to: new Date(c.at(-1).t * 1000).toISOString(), costPerSidePct: +(SIDE * 100).toFixed(2),
  results: Object.entries(V).map(([k, v]) => ({rule: k, total: run(v, 0, c.length), first: run(v, 0, h), second: run(v, h, c.length)}))};
fs.writeFileSync(process.argv[2] || 'job.json', JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
