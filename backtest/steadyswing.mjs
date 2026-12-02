// STEADY quick-swing comparison. Read-only price data. No wallet, no trades.
import fs from 'node:fs';
const GT = 'https://api.geckoterminal.com/api/v2', POOL = 'FA2wage4WKTwYgtPmkaxsegNYze7Anje4bYzZLHyMTkA';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(u) { for (let i = 0; i < 5; i++) { try { const r = await fetch(u); if (r.status === 429) { await sleep(8000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); } catch (e) { if (i === 4) throw e; await sleep(2000); } } }
const info = await j(`${GT}/networks/solana/pools/${POOL}`); const liq = +info.data.attributes.reserve_in_usd;
let raw = [], before = null;
for (let pg = 0; pg < 4; pg++) { await sleep(2200); const d = await j(`${GT}/networks/solana/pools/${POOL}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base` + (before ? `&before_timestamp=${before}` : '')); const l = d.data?.attributes?.ohlcv_list || []; if (!l.length) break; raw.push(...l); before = l.at(-1)[0]; if (l.length < 1000) break; }
const c = [...new Map(raw.map(x => [x[0], x])).values()].sort((x, y) => x[0] - y[0]).map(([t, o, h, l, cl]) => ({t, o, h, l, c: cl}));
const N = c.length, SIZE = 4, NET = 0.04, SIDE = 0.003 + SIZE / (Math.max(liq, 5000) / 2 + SIZE);
// rolling highs
const hiN = w => { const o = new Float64Array(N); for (let i = 0; i < N; i++) { let h = 0; for (let k = Math.max(0, i - w); k < i; k++) h = Math.max(h, c[k].h); o[i] = h; } return o; };
const hi48 = hiN(48), hi288 = hiN(288);
// hourly bars: bar ends at 5-min index i when (i+1) % 12 == 0; values known from index i+1 on
const rsiAt = new Float64Array(N).fill(NaN), swingAt = new Float64Array(N).fill(NaN);
{ const hb = []; for (let i = 11; i < N; i += 12) { const s = c.slice(i - 11, i + 1); hb.push({end: i, h: Math.max(...s.map(x => x.h)), c: s[11].c}); }
  let ag = 0, al = 0;
  for (let k = 1; k < hb.length; k++) {
    const ch = hb[k].c - hb[k - 1].c, g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (k <= 14) { ag += g / 14; al += l / 14; } else { ag = (ag * 13 + g) / 14; al = (al * 13 + l) / 14; }
    const rsi = k >= 14 ? (al === 0 ? 100 : 100 - 100 / (1 + ag / al)) : NaN;
    // latest confirmed swing high: a bar higher than 2 bars on each side
    let sw = NaN; for (let m = k - 2; m >= 2; m--) if (hb[m].h > hb[m - 1].h && hb[m].h > hb[m - 2].h && hb[m].h > hb[m + 1].h && hb[m].h > hb[m + 2].h) { sw = hb[m].h; break; }
    const from = hb[k].end + 1, to = k + 1 < hb.length ? hb[k + 1].end + 1 : N;
    for (let i = from; i < to && i < N; i++) { rsiAt[i] = rsi; swingAt[i] = sw; }
  }
}
// 1d EMA of 5-min closes (288 periods)
const ema = new Float64Array(N); { const a = 2 / 289; ema[0] = c[0].c; for (let i = 1; i < N; i++) ema[i] = a * c[i].c + (1 - a) * ema[i - 1]; }
const trendOK = (f, i) => f === 'none' || (f === 'ema' ? c[i - 1].c > ema[i - 1] : i > 288 && c[i - 1].c > c[i - 289].c);
function run(r, from, to) {
  let pos = null, wait = 0, rearmLow = 0; const tr = [];
  const close = px => { tr.push(SIZE * (1 - SIDE) / pos.entry * px * (1 - SIDE) - SIZE - 2 * NET); pos = null; };
  for (let i = Math.max(from, 289); i < to; i++) {
    const x = c[i];
    if (pos) {
      const stop = pos.entry * (1 - r.sl);
      let tp = pos.entry * (1 + r.tp);
      if (r.exit === 'swing' && pos.swing > pos.entry * 1.02) tp = Math.min(tp, pos.swing);
      if (x.l <= stop) { close(Math.min(stop, x.o) * 0.99); if (r.rearm) rearmLow = x.l; }
      else if (x.h >= tp) close(Math.max(tp, x.o));
      else if (r.exit === 'rsi' && rsiAt[i] > 70 && !(rsiAt[i - 1] > 70) && x.o > pos.entry) close(x.o);
      if (!pos) wait = i + 12;
      continue;
    }
    if (i < wait) continue;
    if (r.rearm && rearmLow) { rearmLow = Math.min(rearmLow, x.l); if (x.h < rearmLow * (1 + r.rearm)) continue; rearmLow = 0; continue; }
    if (!trendOK(r.trend, i)) continue;
    if (r.live) { const up = c[i - 1].c > c[i - 13].c && (c[i - 1].c + c[i - 2].c + c[i - 3].c) / 3 > c.slice(i - 12, i).reduce((s, y) => s + y.c, 0) / 12; if (!up) continue; }
    if (r.entry === 'dip') { const hi = (r.win === 48 ? hi48 : hi288)[i], lim = hi * (1 - r.dip); if (x.l <= lim) pos = {entry: Math.min(lim, x.o), swing: swingAt[i]}; }
    else if (r.entry === 'rsi') { if (rsiAt[i] < r.rsi && !(rsiAt[i - 1] < r.rsi)) pos = {entry: x.o, swing: swingAt[i]}; }
  }
  if (pos) close(c[to - 1].c);
  const f = v => +v.toFixed(2);
  return {pnl: f(tr.reduce((s, t) => s + t, 0)), trades: tr.length, wins: tr.filter(t => t > 0).length, worst: f(Math.min(0, ...tr))};
}
const R = [{name: 'CURRENT LIVE: 60% under 24h high, 1h uptrend check, +50% / -15%, 10% rearm after a stop', entry: 'dip', dip: 0.6, win: 288, live: true, tp: 0.5, sl: 0.15, exit: 'tp', trend: 'none', rearm: 0.1}];
const entries = [];
for (const win of [48, 288]) for (const dip of [0.05, 0.1, 0.15, 0.2]) entries.push({entry: 'dip', win, dip, en: `${dip * 100}% under the ${win === 48 ? '4h' : '24h'} high`});
for (const rsi of [30, 35, 40]) entries.push({entry: 'rsi', rsi, en: `1h RSI crosses under ${rsi}`});
for (const e of entries) for (const trend of ['none', 'ema', 'd24']) for (const tp of [0.08, 0.1, 0.15, 0.2]) for (const exit of ['tp', 'rsi', 'swing']) for (const sl of [0.15, 0.2])
  R.push({...e, trend, tp, exit, sl, name: `${e.en}; trend ${trend === 'none' ? 'none' : trend === 'ema' ? 'price above 1d EMA' : '24h change positive'}; sell +${tp * 100}%` + (exit === 'rsi' ? ' or 1h RSI over 70' : exit === 'swing' ? ' or the prior 1h swing high' : '') + `; stop -${sl * 100}%`});
const h = Math.floor(N / 2);
const res = R.map(r => ({rule: r.name, total: run(r, 0, N), first: run(r, 0, h), second: run(r, h, N)}));
const both = x => x.first.pnl > 0 && x.second.pnl > 0;
const out = {at: new Date().toISOString(), liq: Math.round(liq), days: +(N / 288).toFixed(1), from: new Date(c[0].t * 1000).toISOString(), to: new Date(c.at(-1).t * 1000).toISOString(), costPerSidePct: +(SIDE * 100).toFixed(2),
  current: res[0], bothCount: res.filter(both).length, top: res.slice(1).filter(both).sort((a, b) => b.total.pnl - a.total.pnl).slice(0, 25), topByTotal: res.slice(1).sort((a, b) => b.total.pnl - a.total.pnl).slice(0, 10)};
fs.writeFileSync(process.argv[2] || 'steady-swing.json', JSON.stringify(out, null, 1));
console.log(JSON.stringify({current: out.current, both: out.bothCount, top: out.top.slice(0, 5)}, null, 1));
