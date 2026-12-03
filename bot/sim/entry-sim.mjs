// Entry-quality simulation on REAL 5-minute candles (no wallet, no signer, no network).
// node bot/sim/entry-sim.mjs candles.json outDir
// Every entry variant is sold with the SAME exit rules (J, live since 1:43 PM Dec 3), with the same costs and
// fill rules as exit-sim.mjs. Only look-back data is used at the entry candle. Also writes:
//  - recovery: after each stop-out, did the price come back above the entry within 6 h / 24 h (shakeout), or keep
//    falling 20%+ (real drop)?
//  - volatility classes: results by the coin's normal hourly swing at entry.
import fs from 'node:fs';
import {J, SCEN, simulate, stats, features, sma, med, setSeed, rand} from './exit-sim.mjs';
const [IN = 'candles.json', OUT = 'sim-out'] = process.argv.slice(2);
fs.mkdirSync(OUT, {recursive: true});
const data = JSON.parse(fs.readFileSync(IN, 'utf8'));
const coins = data.coins.filter(c => c.bars.length >= 400);
const NON_MEME = /^(SPYx|GLDx|NVDAx|CRCLx|SPCXx|SPCX|MU|JUP|JupUSD|JupSOL|RAY|wNEAR|ZEC|HYPE|STRK|CASH|MET|PUMP|TRUMP)$/;

// look-back features at candle i
function look(b, i) {
  const f = features(b, i), c = b[i][4];
  const up1h = c > b[i - 12][4], ch1h = (c / b[i - 12][4] - 1) * 100;
  const trend = c > sma(b, i, 12) && sma(b, i, 12) > sma(b, i - 6, 12);
  const vol = b.slice(i - 12, i + 1).reduce((s, x) => s + x[5], 0), volPrev = b.slice(i - 24, i - 12).reduce((s, x) => s + x[5], 0);
  const hi24 = Math.max(...b.slice(i - 288, i).map(x => x[2])), notPumped = c < hi24 * 0.97 || c > hi24;
  const momentum = up1h && trend && notPumped && vol > volPrev;
  const ext4h = (c / sma(b, i, 48) - 1) * 100; // how far above the 4-hour average
  const hl = [0, 1, 2].map(k => Math.min(...b.slice(i - 12 * (k + 1) + 1, i - 12 * k + 1).map(x => x[3]))); // last 3 hourly lows, newest first
  const higherLows = hl[0] > hl[1] && hl[1] > hl[2];
  const ch24 = (c / b[i - 288][4] - 1) * 100;
  return {...f, c, up1h, ch1h, trend, momentum, ext4h, higherLows, volUp: vol > volPrev, ch24};
}
const stopOf = f => f.hrRange ? Math.min(10, Math.max(3, 1.5 * f.hrRange)) : 10; // J's first stop
const V = {
  'M0 momentum (live-like gates, baseline)': x => x.momentum,
  'N1 momentum, no chasing (hour gain under its normal swing, under 4% above the 4-h average)': x => x.momentum && x.ch1h < (x.hrRange || 8) * 0.6 && x.ext4h < 4,
  'N2 momentum, swing fits the stop (1.5x hourly swing within the 10% cap)': x => x.momentum && x.hrRange && x.hrRange * 1.5 <= 10,
  'N3 momentum, fewer/better (higher hourly lows + volume, not stretched)': x => x.momentum && x.higherLows && x.ext4h < 6,
  'N4 = N1 + N2': x => V['N1 momentum, no chasing (hour gain under its normal swing, under 4% above the 4-h average)'](x) && x.hrRange && x.hrRange * 1.5 <= 10,
  'N5 = N1 + N2 + N3': x => V['N4 = N1 + N2'](x) && x.higherLows,
  'N6 = N4 + enough movement to beat costs (hourly swing 3%+)': x => V['N4 = N1 + N2'](x) && x.hrRange >= 3,
  'D1 dip that is turning up (5%+ under the 4-h average)': x => x.ext4h < -5 && x.c > x.c0open && x.prevGreen,
  'D2 = D1 + swing fits the stop': x => V['D1 dip that is turning up (5%+ under the 4-h average)'](x) && x.hrRange && x.hrRange * 1.5 <= 10,
  'R0 random (baseline)': x => x.rnd < 1 / 60,
};
function entries(coin, rule, gapH = 12) {
  const b = coin.bars, out = []; let last = -1e9;
  for (let i = 300; i < b.length - 13; i++) {
    if (b[i][0] - last < gapH * 3.6e6) { rand(); continue; }
    if (b[i + 1][0] - b[i][0] > 30 * 60e3) { rand(); continue; }
    const x = look(b, i); x.c0open = b[i][1]; x.prevGreen = b[i - 1][4] > b[i - 1][1] && x.c > b[i - 2][4]; x.rnd = rand();
    if (rule(x)) { out.push({i, x}); last = b[i][0]; }
  }
  return out;
}
const res = {at: new Date().toISOString(), candlesFrom: new Date(data.at).toISOString(), coins: coins.length, exitRules: 'J (live)', variants: {}}, rows = [];
for (const [name, rule] of Object.entries(V)) {
  setSeed(12345);
  const E = coins.map(c => ({c, idx: entries(c, rule)}));
  const per = {entries: E.reduce((s, e) => s + e.idx.length, 0), coins: E.filter(e => e.idx.length).length};
  for (const [sn, sc] of Object.entries(SCEN)) {
    const rs = E.flatMap(e => e.idx.map(({i, x}) => ({...simulate(e.c, i, J, sc), i, x, c: e.c})));
    per[sn] = stats(rs);
    if (sn !== 'typical') continue;
    const srt = [...rs].sort((a, b) => a.at - b.at), mid = srt.length >> 1;
    per.firstHalf = stats(srt.slice(0, mid)); per.secondHalf = stats(srt.slice(mid));
    per.memeOnly = stats(rs.filter(r => !NON_MEME.test(r.coin)));
    // volatility classes (normal hourly swing at entry)
    const cls = r => !r.hrRange ? 'unknown' : r.hrRange < 4 ? 'calm (<4%/h)' : r.hrRange < 8 ? 'normal (4-8%/h)' : r.hrRange < 15 ? 'wild (8-15%/h)' : 'extreme (15%+/h)';
    per.byVolClass = {}; for (const k of ['calm (<4%/h)', 'normal (4-8%/h)', 'wild (8-15%/h)', 'extreme (15%+/h)', 'unknown']) { const g = rs.filter(r => cls(r) === k); if (g.length) per.byVolClass[k] = stats(g); }
    // hold-time buckets (what timeframe the trades actually played out on)
    const hb = r => r.holdMin < 60 ? 'under 1 h' : r.holdMin < 240 ? '1-4 h' : r.holdMin < 1440 ? '4-24 h' : '24-48 h';
    per.byHold = {}; for (const k of ['under 1 h', '1-4 h', '4-24 h', '24-48 h']) { const g = rs.filter(r => !r.open && hb(r) === k); if (g.length) per.byHold[k] = stats(g); }
    // recovery after stop-outs
    const rec = {stopOuts: 0, backAboveEntry6h: 0, backAboveEntry24h: 0, fell20more24h: 0, wouldProfitHold24h: 0};
    for (const r of rs) {
      if (!/stop loss/.test(r.why)) continue; rec.stopOuts++;
      const b = r.c.bars, ex = r.i + Math.round(r.holdMin / 5), ent = b[r.i + 1][1];
      const w6 = b.slice(ex + 1, ex + 1 + 72), w24 = b.slice(ex + 1, ex + 1 + 288);
      if (w6.some(x => x[2] >= ent * 1.01)) rec.backAboveEntry6h++;
      if (w24.some(x => x[2] >= ent * 1.01)) rec.backAboveEntry24h++;
      if (w24.some(x => x[3] <= ent * 0.8)) rec.fell20more24h++;
      if (w24.length && w24[w24.length - 1][4] > ent * 1.03) rec.wouldProfitHold24h++;
    }
    per.recovery = rec;
    for (const r of rs) rows.push({variant: name, coin: r.coin, at: new Date(r.at).toISOString(), open: r.open, why: r.why, pnl: r.pnl, mfe: r.mfe, mae: r.mae, holdMin: r.holdMin,
      stopPct: r.stopPct, hrRange: r.hrRange, ch1h: r.x.ch1h, ext4h: r.x.ext4h, ch24h: r.x.ch24, higherLows: r.x.higherLows, meme: !NON_MEME.test(r.coin)});
  }
  res.variants[name] = per;
}
fs.writeFileSync(OUT + '/entry-sim-results.json', JSON.stringify(res, null, 1));
const keys = Object.keys(rows[0] || {});
fs.writeFileSync(OUT + '/entry-sim-positions.csv', keys.join(',') + '\n' + rows.map(r => keys.map(k => typeof r[k] === 'number' ? +r[k].toFixed(4) : JSON.stringify(r[k] ?? '')).join(',')).join('\n'));
for (const [n, p] of Object.entries(res.variants)) {
  const t = p.typical, f = p.favorable, s = p.stressed;
  console.log(n.slice(0, 60).padEnd(60), 'n', String(t.complete).padStart(3), '| fav', String(f.net).padStart(7), '| typ', String(t.net).padStart(7), `(${t.expectancy}/trade)`, '| str', String(s.net).padStart(7), '| win', t.winRate, 'PF', t.profitFactor, '| halves', p.firstHalf.net, p.secondHalf.net, '| meme', p.memeOnly.net);
}
