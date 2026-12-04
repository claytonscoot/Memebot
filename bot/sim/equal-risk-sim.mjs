// Equal-risk stop distance and position size (ChatGPT 11:40 PM #15-16). RESEARCH ONLY: live stops stay capped at -10%,
// established stops are never widened, J stays the live exit. node bot/sim/equal-risk-sim.mjs candles.json [outDir]
// Same entries for every row; only the initial stop distance (and so the size) changes. Size = risk budget / stop distance,
// clamped to the live per-coin cap ($20) and a $3 minimum trade, so very tight stops cannot reach equal risk (size hits the
// cap) and very wide stops overshoot it (size hits the minimum). Costs: 0.35% per side plus a fixed $0.02 network fee per
// sale or buy (same model as exit-sim); fixed fees weigh more on small positions.
import fs from 'node:fs';
import {J, SCEN, simulate, sma, setSeed, rand} from './exit-sim.mjs';
const [IN = 'candles.json', OUT = 'sim-out'] = process.argv.slice(2); fs.mkdirSync(OUT, {recursive: true});
const data = JSON.parse(fs.readFileSync(IN, 'utf8')), EX = new Set((process.env.EXCLUDE || '').split(',').filter(Boolean));
const coins = data.coins.filter(c => c.bars.length >= 400 && !EX.has(c.symbol));
const RISK = +(process.env.RISK_USD || 1), CAP = 20, MIN = 3, NET_FEE = 0.02, BASE = 10;
function entries(coin, kind) { const b = coin.bars, out = []; let last = -1e9;
  for (let i = 300; i < b.length - 13; i++) { if (b[i][0] - last < 12 * 3.6e6) continue; if (b[i + 1][0] - b[i][0] > 30 * 60e3) continue; let ok;
    if (kind === 'random') ok = rand() < 1 / 60;
    else { const c = b[i][4], up1h = c > b[i - 12][4], trend = c > sma(b, i, 12) && sma(b, i, 12) > sma(b, i - 6, 12), hi24 = Math.max(...b.slice(i - 288, i).map(x => x[2]));
      const vol = b.slice(i - 12, i + 1).reduce((s, x) => s + x[5], 0), volPrev = b.slice(i - 24, i - 12).reduce((s, x) => s + x[5], 0); ok = up1h && trend && (c < hi24 * 0.97 || c > hi24) && vol > volPrev; }
    if (ok) { out.push(i); last = b[i][0]; } } return out; }
// rescale a $10 result to size S: proportional part scales, fixed network fees do not
const scale = (r, S) => { const fixed = NET_FEE * (1 + Math.max(1, r.parts)); return (r.pnl + fixed) * S / BASE - fixed; };
const STOPS = [3, 5, 8, 10, 15, 20, 25, 35], res = {};
for (const kind of ['momentum (previous funded entry)', 'random (baseline)']) {
  setSeed(12345); const E = coins.flatMap(c => entries(c, kind.startsWith('random') ? 'random' : 'mom').map(i => ({c, i})));
  for (const s of STOPS) for (const variant of ['J exits with this initial stop', '2% rule style: half at +100%, rest on J trail']) {
    const m = variant.startsWith('J') ? {...J, stopPct: () => s} : {...J, stopPct: () => s, tp1: () => 100, tpFrac: 0.5};
    const size = Math.max(MIN, Math.min(CAP, RISK / (s / 100))), rs = E.map(({c, i}) => simulate(c, i, m, SCEN.typical)); // positions still open after 48 h are marked to market (dropping them would favour wide stops)
    const p = rs.map(r => scale(r, size)), n = p.length, sum = p.reduce((a, x) => a + x, 0), w = p.filter(x => x > 0), l = p.filter(x => x <= 0);
    let eq = 0, pk = 0, dd = 0; for (const [k, r] of rs.entries()) { eq += p[k]; pk = Math.max(pk, eq); dd = Math.min(dd, eq - pk); }
    const sorted = [...p].sort((a, b) => b - a), exTop = n > 1 ? (sum - sorted[0]) / (n - 1) : null;
    const key = `${kind} | stop ${s}% | ${variant}`;
    res[key] = {stopPct: s, size: +size.toFixed(2), riskAtStop: +(size * s / 100).toFixed(2), n, net: +sum.toFixed(2), perTrade: +(sum / n).toFixed(3), perTradeExTop1: exTop == null ? null : +exTop.toFixed(3),
      winRate: +(w.length / n * 100).toFixed(1), openAt48h: rs.filter(r => r.open).length, profitFactor: l.length ? +(w.reduce((a, x) => a + x, 0) / -l.reduce((a, x) => a + x, 0)).toFixed(2) : null, maxDrawdown: +dd.toFixed(2),
      worst: +Math.min(...p).toFixed(2), stopOuts: rs.filter(r => /stop loss/.test(r.why)).length, perDollarRisked: +(sum / n / (size * s / 100)).toFixed(3)};
    const o = res[key]; console.log(kind.slice(0, 9).padEnd(9), ('stop ' + s + '%').padEnd(9), variant.slice(0, 14).padEnd(14), 'size $' + String(o.size).padEnd(6), 'n', o.n, 'net', String(o.net).padStart(7), '/tr', String(o.perTrade).padStart(7), 'exTop1', String(o.perTradeExTop1).padStart(7), 'PF', o.profitFactor, 'DD', o.maxDrawdown, 'stopouts', o.stopOuts, 'open48h', o.openAt48h);
  }
}
fs.writeFileSync(OUT + '/equal-risk.json', JSON.stringify({at: new Date().toISOString(), riskUsd: RISK, cap: CAP, minTrade: MIN, note: 'Research only. Live stops unchanged (cap -10%, never widened). J remains the live exit.', results: res}, null, 1));
