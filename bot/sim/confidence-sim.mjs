// Hard entry filters vs graduated, cost-aware confidence, on REAL 5-minute candles (no wallet, no signer, no network).
// node bot/sim/confidence-sim.mjs candles.json outDir
// Every variant sells with the SAME live exit rules (J) and the same costs/fill rules as exit-sim.mjs.
// PROXY: the live confidence() needs order flow, support lines and Jupiter data that old candles don't have. The score
// below is a candle-only stand-in for the confidence ENGINE design (section 13), not the live score. Label it as proxy.
import fs from 'node:fs';
import {J, SCEN, simulate, stats, features, sma, setSeed, rand, clamp} from './exit-sim.mjs';
const [IN = 'candles.json', OUT = 'sim-out'] = process.argv.slice(2);
fs.mkdirSync(OUT, {recursive: true});
const data = JSON.parse(fs.readFileSync(IN, 'utf8'));
const NON_MEME = /^(SPYx|GLDx|NVDAx|CRCLx|SPCXx|SPCX|MU|JUP|JupUSD|JupSOL|RAY|wNEAR|ZEC|HYPE|STRK|CASH|MET|PUMP|TRUMP)$/;
const EXCL = new Set((process.env.EXCLUDE || '').split(',').filter(Boolean)); // e.g. EXCLUDE=QTC,CLAUDIA: re-run without outlier coins
const coins = data.coins.filter(c => c.bars.length >= 400 && !EXCL.has(c.symbol));
const COST = 3; // % typical round trip at $10 (fees + slippage), from the exit simulation

// market breadth at each 5-min time: median 1-h change of all coins (for relative strength)
const byT = new Map();
for (const c of coins) { const b = c.bars; for (let i = 12; i < b.length; i++) { const k = b[i][0]; if (!byT.has(k)) byT.set(k, []); byT.get(k).push((b[i][4] / b[i - 12][4] - 1) * 100); } }
const mkt = new Map([...byT].map(([k, a]) => { a.sort((x, y) => x - y); return [k, a.length >= 8 ? a[a.length >> 1] : null]; }));

function look(b, i) {
  const f = features(b, i), c = b[i][4];
  const ch1h = (c / b[i - 12][4] - 1) * 100, up1h = ch1h > 0;
  const trend = c > sma(b, i, 12) && sma(b, i, 12) > sma(b, i - 6, 12);
  const vol = b.slice(i - 12, i + 1).reduce((s, x) => s + x[5], 0), volPrev = b.slice(i - 24, i - 12).reduce((s, x) => s + x[5], 0);
  const hi24 = Math.max(...b.slice(i - 288, i).map(x => x[2])), notPumped = c < hi24 * 0.97 || c > hi24;
  const ext = {h2: (c / sma(b, i, 24) - 1) * 100, h3: (c / sma(b, i, 36) - 1) * 100, h4: (c / sma(b, i, 48) - 1) * 100, h6: (c / sma(b, i, 72) - 1) * 100};
  const hl = [0, 1, 2].map(k => Math.min(...b.slice(i - 12 * (k + 1) + 1, i - 12 * k + 1).map(x => x[3])));
  const higherLows = hl[0] > hl[1] && hl[1] > hl[2];
  const turning = c > b[i][1] && b[i - 1][4] > b[i - 1][1] && c > b[i - 2][4];
  const m = mkt.get(b[i][0]); const rel = m == null ? null : ch1h - m;
  const off24 = hi24 > 0 ? (1 - c / hi24) * 100 : 0, fall15 = c < b[i - 3][4];
  return {...f, c, ch1h, up1h, trend, volUp: vol > volPrev, notPumped, ext, higherLows, turning, mkt1h: m, rel, ch24: (c / b[i - 288][4] - 1) * 100, off24, fall15};
}

// ---- candle-only proxy of a graduated confidence engine (0-100) ----
// Opportunity factors are weighted; nothing here is a hard block except risk compatibility (swing x1.5 must fit the
// -10% stop cap: a trade that needs a wider stop can't qualify however good it looks, section 6).
function score(x, extKey = 'h4', steep = false) {
  const s = x.hrRange; if (!s) return null;
  let p = 50; const parts = {};
  const add = (k, v) => { parts[k] = Math.round(v * 10) / 10; p += v; };
  add('trend', x.trend ? 8 : -4);
  add('volume', x.volUp ? 6 : -2);
  add('hourly (weighted)', x.up1h ? 5 : 0);
  add('higher lows', x.higherLows ? 6 : 0);
  // volatility suitability: best around 3-6%/h, fading smoothly (no cliff at 3.00)
  if (steep) { // G: same factors, but the evidence-backed ones (swing 3-6%, no chasing, trend+volume) weigh much more
    add('trend+volume', x.trend && x.volUp ? 10 : -10); add('hourly (weighted)', x.up1h ? 6 : -4);
    add('volatility fit', s < 6 ? clamp((s - 3) * 12, -36, 12) : clamp(12 - (s - 6) * 8, -20, 12));
    add('chasing (hour)', -clamp((x.ch1h / s - 0.45) * 60, 0, 30)); add('chasing (avg)', -clamp((x.ext[extKey] - 3) * 12, 0, 30));
    add('recovery', x.ext.h4 < -5 && x.turning ? 25 : 0); add('pumped (24-h high)', x.notPumped ? 0 : -15);
    if (x.rel != null) add('relative strength', clamp(x.rel * 1.5, -8, 8));
    return {score: clamp(Math.round(p), 0, 100), parts};
  }
  add('volatility fit', s < 6 ? clamp((s - 1.5) * 5, -5, 12) : clamp(12 - (s - 6) * 6, -15, 12));
  // cost-aware expected move: a normal 4-6 h move (~2x hourly swing) minus the ~3% round trip
  add('net move after costs', clamp((2 * s - COST) * 1.5, -12, 10));
  // graduated anti-chasing: grows with how stretched the hour is vs normal swing, and with distance over the average
  add('chasing (hour)', -clamp((x.ch1h / s - 0.4) * 20, 0, 18));
  add('chasing (avg)', -clamp((x.ext[extKey] - 2) * 3, 0, 18));
  // recovery: under the 4-h average but turning up with higher lows
  add('recovery', x.ext.h4 < -3 && x.turning ? (x.higherLows ? 10 : 5) : 0);
  // relative strength vs the median coin this hour
  if (x.rel != null) add('relative strength', clamp(x.rel * 1.5, -8, 8));
  return {score: clamp(Math.round(p), 0, 100), parts};
}

// ---- Confidence V3 (research only; ChatGPT 6:20 PM design). Fixed illustrative weights, NOT tuned on this data. ----
// Expected net opportunity 25 · entry price quality 20 · volatility/stop fit 20 · trend or recovery 15 · relative strength 10 · participation 10
function v3(x) {
  const s = x.hrRange; if (!s || s * 1.5 > 10) return null; // stop fit is a mandatory gate, not points
  const P = {};
  P.netOpp = 25 * clamp((2 * s - COST) / 8, 0, 1);                                    // ~4-6 h move (2x hourly swing) minus ~3% costs
  P.entry = 20 - clamp((x.ext.h4 - 1) * 5, 0, 12) - clamp((x.ch1h / s - 0.3) * 20, 0, 8) + (x.higherLows ? 0 : -3);
  P.entry = clamp(P.entry, 0, 20);
  P.vol = s < 3 ? 20 * clamp((s - 1.5) / 1.5, 0, 1) : s <= 6 ? 20 : 20 * clamp((6.67 - s) / 0.67, 0, 1);
  const mom = x.trend && x.volUp, rec = x.ext.h4 < -3 && x.turning;
  P.structure = mom || (rec && x.higherLows) ? 15 : rec || x.trend ? 7 : 0;
  P.relStr = x.rel == null ? 5 : clamp(5 + x.rel * 1.5, 0, 10);
  P.particip = (x.volUp ? 5 : 0) + (x.turning ? 5 : 0);
  const score = Math.round(Object.values(P).reduce((a, b) => a + b, 0));
  return {score, parts: Object.fromEntries(Object.entries(P).map(([k, v]) => [k, Math.round(v * 10) / 10])), type: mom ? 'momentum' : rec ? 'recovery' : 'other'};
}
const riskFits = x => x.hrRange && x.hrRange * 1.5 <= 10;
const N6 = (x, k) => x.trend && x.volUp && x.notPumped && x.up1h && riskFits(x) && x.hrRange >= 3 && x.ch1h < 0.6 * x.hrRange && x.ext[k] < 4;
const V = {
  'A previous funded entry (momentum, hourly-up hard)': x => x.trend && x.volUp && x.notPumped && x.up1h,
  'B live 2026-12-03h hard filters, 3-h average (as deployed)': x => N6(x, 'h3'),
  'B4 same, 4-h average (as simulated)': x => N6(x, 'h4'),
  'B2 same, 2-h average': x => N6(x, 'h2'),
  'B6 same, 6-h average': x => N6(x, 'h6'),
  'B-no3 live filters without the 3% minimum (3-h)': x => x.trend && x.volUp && x.notPumped && x.up1h && riskFits(x) && x.ch1h < 0.6 * x.hrRange && x.ext.h3 < 4,
  'B-2.5 live filters with a 2.5% minimum (3-h)': x => x.trend && x.volUp && x.notPumped && x.up1h && riskFits(x) && x.hrRange >= 2.5 && x.ch1h < 0.6 * x.hrRange && x.ext.h3 < 4,
  'E recovery (D2: dip turning up, swing fits stop)': x => x.ext.h4 < -5 && x.turning && riskFits(x),
};
for (const t of [60, 65, 70, 75, 80, 85, 90, 95]) V[`C graduated proxy score >= ${t} (risk fit hard)`] = x => riskFits(x) && x.sc >= t;
V['F graduated >= 75 AND (momentum OR recovery) setup'] = x => riskFits(x) && x.sc >= 75 && ((x.trend && x.volUp) || (x.ext.h4 < -3 && x.turning));
for (const t of [60, 65, 70, 75, 80, 85]) V[`G steep graduated proxy >= ${t} (risk fit hard)`] = x => riskFits(x) && x.sg >= t;
for (const t of [60, 70, 75, 80, 85]) V[`V3 research score >= ${t}`] = x => x.s3 >= t;
V['V3 >= 70, momentum type only'] = x => x.s3 >= 70 && x.t3 === 'momentum';
V['V3 >= 70, recovery type only'] = x => x.s3 >= 70 && x.t3 === 'recovery';
V['C + hard 3% minimum, score >= 70'] = x => riskFits(x) && x.hrRange >= 3 && x.sc >= 70;
V['R random (baseline)'] = x => x.rnd < 1 / 60;
// ---- Sim-to-live parity ladder (ChatGPT 11:40 PM #4). Each step adds ONE live feature the candles can support; the
// difference between steps is that feature's contribution. Unsupported (no historical data): live order flow (buy/sell
// counts), Jupiter organic/holder data, rug-guard live checks, single-tick spike protection (intra-bar), exact live confidence.
const fadeBlock = x => x.off24 >= 35 && x.fall15; // live "Fading after a pump" (35%+ under the 24h high and still falling 15 min)
const P0 = x => N6(x, 'h3');
V['P0 parity: live hard filters (3-h avg) = partial reproduction'] = P0;
V['P1 parity: P0 + post-pump fade block'] = x => P0(x) && !fadeBlock(x);
V['P2 parity: P1 + proxy confidence >= 70'] = x => P0(x) && !fadeBlock(x) && x.sc >= 70;
V['P3 parity: P2 with a market-down penalty (-10 when the median coin is down this hour)'] = x => P0(x) && !fadeBlock(x) && x.sc - (x.mkt1h != null && x.mkt1h < 0 ? 10 : 0) >= 70;

function entries(coin, rule) {
  const b = coin.bars, out = []; let last = -1e9;
  for (let i = 300; i < b.length - 13; i++) {
    if (b[i][0] - last < 12 * 3.6e6) { rand(); continue; }
    if (b[i + 1][0] - b[i][0] > 30 * 60e3) { rand(); continue; }
    const x = look(b, i); const sc = score(x); x.sc = sc?.score ?? -1; x.parts = sc?.parts; const g = score(x, 'h4', true); x.sg = g?.score ?? -1; x.gparts = g?.parts; const v = v3(x); x.s3 = v?.score ?? -1; x.p3 = v?.parts; x.t3 = v?.type; x.rnd = rand();
    if (rule(x)) { out.push({i, x}); last = b[i][0]; }
  }
  return out;
}
const half = arr => { const s = [...arr].sort((a, b) => a.at - b.at), m = s.length >> 1; return [s.slice(0, m), s.slice(m)]; };
// rough 90% interval on expectancy (normal approx): shows how little 30-60 trades can prove
const ci = rs => { const d = rs.filter(r => !r.open).map(r => r.pnl); if (d.length < 5) return null; const m = d.reduce((a, b) => a + b, 0) / d.length, sd = Math.sqrt(d.reduce((a, b) => a + (b - m) ** 2, 0) / (d.length - 1)); return [+(m - 1.645 * sd / Math.sqrt(d.length)).toFixed(3), +(m + 1.645 * sd / Math.sqrt(d.length)).toFixed(3)]; };
// REENTRY=1 (Dec 3 FLOAT rebuy): trade each coin in sequence (one position at a time, no 12-h spacing). After a WINNING
// exit, the next buy must also pass the re-entry rule being tested; after a LOSING exit every variant uses the owner's
// live rule (price back above the sell). Same entry signal, same J exits, same costs for all variants.
if (process.env.REENTRY) {
  const sigOf = V[process.env.REENTRY_ENTRY || 'C graduated proxy score >= 60 (risk fit hard)'];
  const COSTP = COST;
  const R = {
    'A unrestricted (live today)': () => true,
    'B price above previous exit': (x, e) => x.c > e.exitPx,
    'C fresh signal (signal switched off at least once since the exit)': (x, e) => e.signalOff,
    'D recovery: dipped >= 1x hourly swing under the exit, now back above the lock level': (x, e) => e.dipped && x.c > e.lvl,
    'E cost-aware: expected move (1.5x swing) >= 2x costs and score >= score at exit + 5': (x, e) => 1.5 * x.hrRange >= 2 * COSTP && x.sc >= e.scoreAtExit + 5,
    'G B or D (renewed strength above the exit, or a real dip-and-recovery)': (x, e) => x.c > e.exitPx || (e.dipped && x.c > e.lvl),
    'B1 strict: price above previous winning exit': (x, e) => x.c > e.exitPx,
    'B2 deployed: above exit OR 2x swing under exit': (x, e) => x.c > e.exitPx || x.c <= e.exitPx * (1 - 2 * (e.swing || 3) / 100),
    'B3 above exit OR (2x swing dip AND recovery: turning, higher lows, 1h up)': (x, e) => x.c > e.exitPx || (x.c <= e.exitPx * (1 - 2 * (e.swing || 3) / 100) && x.turning && x.higherLows && x.up1h),
    'B4 above exit OR (2x swing dip AND score >= exit score + 10 AND 1.5x swing >= 2x costs)': (x, e) => x.c > e.exitPx || (x.c <= e.exitPx * (1 - 2 * (e.swing || 3) / 100) && x.sc >= e.scoreAtExit + 10 && 1.5 * x.hrRange >= 2 * COSTP),
    'F C and (B or D) and E': (x, e) => e.signalOff && (x.c > e.exitPx || (e.dipped && x.c > e.lvl)) && 1.5 * x.hrRange >= 2 * COSTP && x.sc >= e.scoreAtExit + 5,
  };
  const out = {};
  for (const [rn, rule] of Object.entries(R)) { setSeed(12345); const rs = [];
    for (const c of coins) { const b = c.bars; let i = 300, ex = null;
      while (i < b.length - 13) {
        const x = look(b, i); const sc = score(x); x.sc = sc?.score ?? -1; x.rnd = rand();
        const sig = sigOf(x);
        if (ex && !sig) ex.signalOff = true;
        if (ex && x.c <= ex.exitPx * (1 - (ex.swing || 3) / 100)) ex.dipped = true;
        let ok = sig;
        if (ok && ex) ok = ex.win ? rule(x, ex) : x.c > ex.exitPx;
        if (!ok) { i++; continue; }
        const r = simulate(c, i, J, SCEN.typical); rs.push({...r, reentry: !!ex, afterWin: !!ex?.win, gapMin: ex ? (b[i][0] - ex.at) / 60e3 : null});
        if (r.open || r.endI == null) break;
        const xe = look(b, r.endI); const se = score(xe);
        ex = {win: r.pnl > 0, exitPx: b[r.endI][4], lvl: r.exitLvl || b[r.endI][4], at: b[r.endI][0], swing: x.hrRange, scoreAtExit: se?.score ?? x.sc, signalOff: false, dipped: false};
        i = r.endI + 1; } }
    const d = rs.filter(r => !r.open).map(r => r.pnl).sort((a, b) => b - a), m = a => a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : null, st = stats(rs);
    const re = rs.filter(r => r.afterWin && !r.open), [h1, h2] = half(rs);
    let peakEq = 0, eq = 0, dd = 0; for (const r of [...rs].sort((a, b) => a.at - b.at)) { if (r.open) continue; eq += r.pnl; peakEq = Math.max(peakEq, eq); dd = Math.min(dd, eq - peakEq); }
    const gw = d.filter(v => v > 0).reduce((a, v) => a + v, 0), gl = -d.filter(v => v < 0).reduce((a, v) => a + v, 0);
    out[rn] = {trades: st.complete, net: st.net, perTrade: st.expectancy, median: d.length ? +d[d.length >> 1].toFixed(3) : null, exTop1: m(d.slice(1)), profitFactor: gl ? +(gw / gl).toFixed(2) : null, maxDrawdown: +dd.toFixed(2), worst: d.length ? +d[d.length - 1].toFixed(2) : null,
      costsPaid: +rs.reduce((a, r) => a + (r.costs || 0), 0).toFixed(2), reentriesAfterWin: re.length, reentryAfterWinNet: +re.reduce((a, r) => a + r.pnl, 0).toFixed(2), reentryAfterWinPerTrade: m(re.map(r => r.pnl)), quickReentries30m: re.filter(r => r.gapMin <= 30).length, dev: stats(h1).expectancy, val: stats(h2).expectancy};
    const o = out[rn]; console.log(rn.slice(0, 60).padEnd(60), 'n', String(o.trades).padStart(4), 'net', String(o.net).padStart(8), '/tr', String(o.perTrade).padStart(6), 'PF', o.profitFactor, 'DD', o.maxDrawdown, 'costs', o.costsPaid, '| after-win re-entries', o.reentriesAfterWin, 'net', o.reentryAfterWinNet, '/tr', o.reentryAfterWinPerTrade, '<=30m', o.quickReentries30m, '| dev', o.dev, 'val', o.val); }
  fs.writeFileSync(OUT + '/reentry-compare.json', JSON.stringify({entry: process.env.REENTRY_ENTRY || 'C graduated proxy score >= 60 (risk fit hard)', variants: out}, null, 1)); process.exit(0); }
// EXIT_COMPARE=1: same entries, different profit locks (Dec 3 PQC review). Prints a table and writes exit-compare.json.
if (process.env.EXIT_COMPARE) { const {M} = await import('./exit-sim.mjs'); const out = {};
  const pick = ['A previous funded entry (momentum, hourly-up hard)', 'B4 same, 4-h average (as simulated)', 'V3 research score >= 70', 'C graduated proxy score >= 60 (risk fit hard)'];
  const exits = Object.keys(M).filter(k => /^J |^W|^I3|^X/.test(k));
  for (const en of pick) { setSeed(12345); const E = coins.map(c => ({c, idx: entries(c, V[en])}));
    for (const xn of exits) { const rs = E.flatMap(e => e.idx.map(({i, x}) => ({...simulate(e.c, i, M[xn], SCEN.typical), i, x}))), st = stats(rs);
      const d = rs.filter(r => !r.open).map(r => r.pnl).sort((a, b) => b - a), m = a => a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : null;
      const [h1, h2] = half(rs), stS = stats(E.flatMap(e => e.idx.map(({i}) => simulate(e.c, i, M[xn], SCEN.stressed))));
      const cap = rs.filter(r => r.mfe >= 10 && !r.open), capAvg = cap.length ? +(cap.reduce((a, r) => a + (r.captured || 0), 0) / cap.length).toFixed(2) : null;
      out[en + ' | ' + xn] = {n: st.complete, net: st.net, perTrade: st.expectancy, exTop1: m(d.slice(1)), exTop3: m(d.slice(3)), median: d.length ? +d[d.length >> 1].toFixed(3) : null, dev: stats(h1).expectancy, val: stats(h2).expectancy, stressedNet: stS.net, bigMoveCapture: capAvg, bigMoves: cap.length};
      const o = out[en + ' | ' + xn]; console.log(en.slice(0, 22).padEnd(22), xn.slice(0, 44).padEnd(44), 'n', String(o.n).padStart(3), 'net', String(o.net).padStart(7), '/tr', String(o.perTrade).padStart(6), 'exTop1', String(o.exTop1).padStart(6), 'med', String(o.median).padStart(6), 'dev', String(o.dev).padStart(6), 'val', String(o.val).padStart(6), 'str', String(o.stressedNet).padStart(7), 'cap10+', o.bigMoveCapture, '(' + o.bigMoves + ')'); } }
  // Paired differences (ChatGPT 9:05 PM #14, #15, #21): same entry, alternative minus J
  const paired = {};
  for (const [en, xn] of [['B4 same, 4-h average (as simulated)', 'W3 J, swing lock 1.5x, only swing >= 4%'], ['V3 research score >= 70', 'X2 J, runner: half at the target, rest on a 20% trail'], ['A previous funded entry (momentum, hourly-up hard)', 'W3 J, swing lock 1.5x, only swing >= 4%'], ['C graduated proxy score >= 60 (risk fit hard)', 'X2 J, runner: half at the target, rest on a 20% trail']]) {
    setSeed(12345); const E = coins.map(c => ({c, idx: entries(c, V[en])}));
    for (const sc of ['typical', 'stressed']) {
      const rows = E.flatMap(e => e.idx.map(({i, x}) => { const j = simulate(e.c, i, M['J combined (live for new trades)'], SCEN[sc]), a = simulate(e.c, i, M[xn], SCEN[sc]); return {coin: j.coin, at: j.at, mkt: x.mkt1h, d: a.pnl - j.pnl, j: j.pnl, a: a.pnl, maeJ: j.mae, maeA: a.mae, extraSales: a.parts - j.parts, extraCosts: a.costs - j.costs}; }));
      const st = rs => { const d = rs.map(r => r.d).sort((x, y) => x - y), n = d.length, m = n ? d.reduce((x, y) => x + y, 0) / n : null, sd = n > 1 ? Math.sqrt(d.reduce((x, y) => x + (y - m) ** 2, 0) / (n - 1)) : null;
        return {n, meanDiff: m == null ? null : +m.toFixed(3), medianDiff: n ? +d[n >> 1].toFixed(3) : null, totalDiff: +d.reduce((x, y) => x + y, 0).toFixed(2), improved: rs.filter(r => r.d > 0.005).length, worse: rs.filter(r => r.d < -0.005).length, same: rs.filter(r => Math.abs(r.d) <= 0.005).length,
          maxGain: n ? +d[n - 1].toFixed(2) : null, maxLoss: n ? +d[0].toFixed(2) : null, ci90: sd ? [+(m - 1.645 * sd / Math.sqrt(n)).toFixed(3), +(m + 1.645 * sd / Math.sqrt(n)).toFixed(3)] : null,
          worstTradeJ: n ? +Math.min(...rs.map(r => r.j)).toFixed(2) : null, worstTradeAlt: n ? +Math.min(...rs.map(r => r.a)).toFixed(2) : null, avgMaeJ: n ? +(rs.reduce((x, r) => x + r.maeJ, 0) / n).toFixed(2) : null, avgMaeAlt: n ? +(rs.reduce((x, r) => x + r.maeA, 0) / n).toFixed(2) : null, extraSales: rs.reduce((x, r) => x + r.extraSales, 0), extraCosts: +rs.reduce((x, r) => x + r.extraCosts, 0).toFixed(2)}; };
      const byCoin = {}; for (const r of rows) byCoin[r.coin] = (byCoin[r.coin] || 0) + r.d; const topCoin = Object.entries(byCoin).sort((a, b) => b[1] - a[1])[0];
      const exTopDiff = [...rows].sort((a, b) => b.d - a.d);
      paired[en.slice(0, 3) + ' ' + xn.slice(0, 2) + ' ' + sc] = {all: st(rows), exQTC: st(rows.filter(r => !/QTC/i.test(r.coin))), exTopCoin: {coin: topCoin?.[0], share: topCoin ? +topCoin[1].toFixed(2) : null, ...st(rows.filter(r => r.coin !== topCoin?.[0]))}, exTop1Diff: st(exTopDiff.slice(1)), exTop3Diff: st(exTopDiff.slice(3)),
        marketUp: st(rows.filter(r => r.mkt > 1)), marketFlat: st(rows.filter(r => r.mkt != null && Math.abs(r.mkt) <= 1)), marketDown: st(rows.filter(r => r.mkt != null && r.mkt < -1)), coins: Object.keys(byCoin).length};
      const P = paired[en.slice(0, 3) + ' ' + xn.slice(0, 2) + ' ' + sc]; console.log('PAIRED', en.slice(0, 3), xn.slice(0, 2), sc.padEnd(8), JSON.stringify({all: P.all, exQTC: P.exQTC.meanDiff, exTopCoin: [P.exTopCoin.coin, P.exTopCoin.meanDiff], exTop1: P.exTop1Diff.meanDiff, exTop3: P.exTop3Diff.meanDiff, up: [P.marketUp.n, P.marketUp.meanDiff], flat: [P.marketFlat.n, P.marketFlat.meanDiff], down: [P.marketDown.n, P.marketDown.meanDiff], coins: P.coins}));
    } }
  out._paired = paired;
  fs.writeFileSync(OUT + '/exit-compare.json', JSON.stringify(out, null, 1)); process.exit(0); }
const res = {at: new Date().toISOString(), candlesFrom: new Date(data.at).toISOString(), coins: coins.length, exitRules: 'J (live)', proxy: true, variants: {}}, rows = [];
for (const [name, rule] of Object.entries(V)) {
  setSeed(12345);
  const E = coins.map(c => ({c, idx: entries(c, rule)}));
  const per = {entries: E.reduce((s, e) => s + e.idx.length, 0)};
  for (const [sn, sc] of Object.entries(SCEN)) {
    const rs = E.flatMap(e => e.idx.map(({i, x}) => ({...simulate(e.c, i, J, sc), i, x})));
    per[sn] = stats(rs);
    if (sn !== 'typical') continue;
    per.ci90PerTrade = ci(rs);
    { const d = rs.filter(r => !r.open).map(r => r.pnl).sort((a, b) => b - a), m = a => a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : null;
      per.perTradeExTop1 = m(d.slice(1)); per.perTradeExTop3 = m(d.slice(3)); per.medianPerTrade = d.length ? +d[d.length >> 1].toFixed(3) : null;
      setSeed(777); const bs = []; for (let k = 0; k < 4000 && d.length > 4; k++) { let t = 0; for (let j = 0; j < d.length; j++) t += d[Math.floor(rand() * d.length)]; bs.push(t / d.length); } bs.sort((a, b) => a - b);
      per.bootstrap90PerTrade = bs.length ? [+bs[Math.floor(bs.length * 0.05)].toFixed(3), +bs[Math.floor(bs.length * 0.95)].toFixed(3)] : null; }
    const [h1, h2] = half(rs); per.firstHalf = stats(h1).net; per.secondHalf = stats(h2).net; per.devPerTrade = stats(h1).expectancy; per.validationPerTrade = stats(h2).expectancy;
    per.memeOnly = stats(rs.filter(r => !NON_MEME.test(r.coin)));
    per.byMarket = {}; for (const [k, f] of [['market down (median coin < -1%/h)', r => r.x.mkt1h != null && r.x.mkt1h < -1], ['market flat', r => r.x.mkt1h != null && Math.abs(r.x.mkt1h) <= 1], ['market up (> +1%/h)', r => r.x.mkt1h > 1]]) { const g = rs.filter(f); if (g.length) per.byMarket[k] = stats(g); }
    for (const r of rs) rows.push({variant: name, coin: r.coin, at: new Date(r.at).toISOString(), open: r.open, why: r.why, pnl: r.pnl, mfe: r.mfe, mae: r.mae, holdMin: r.holdMin,
      swing: r.x.hrRange, ch1h: r.x.ch1h, ext3h: r.x.ext.h3, ext4h: r.x.ext.h4, rel: r.x.rel, score: r.x.sc, steepScore: r.x.sg, v3: r.x.s3, v3type: r.x.t3, v3parts: JSON.stringify(r.x.p3 || {}), parts: JSON.stringify(r.x.parts || {})});
  }
  res.variants[name] = per;
}
// 3-h vs 4-h: how often do they disagree on the SAME candidate moments (all N6 candidates without the average check)?
{ let both = 0, only3 = 0, only4 = 0, neither = 0;
  for (const c of coins) { const b = c.bars; for (let i = 300; i < b.length - 13; i++) { const x = look(b, i);
    if (!(x.trend && x.volUp && x.notPumped && x.up1h && riskFits(x) && x.hrRange >= 3 && x.ch1h < 0.6 * x.hrRange)) continue;
    const a = x.ext.h3 < 4, d = x.ext.h4 < 4; if (a && d) both++; else if (a) only3++; else if (d) only4++; else neither++; } }
  res.avgWindowAgreement = {candidateMoments: both + only3 + only4 + neither, bothPass: both, only3hPasses: only3, only4hPasses: only4, bothBlock: neither}; }
fs.writeFileSync(OUT + '/confidence-sim-results.json', JSON.stringify(res, null, 1));
const keys = Object.keys(rows[0] || {});
fs.writeFileSync(OUT + '/confidence-sim-positions.csv', keys.join(',') + '\n' + rows.map(r => keys.map(k => typeof r[k] === 'number' ? +r[k].toFixed(4) : JSON.stringify(r[k] ?? '')).join(',')).join('\n'));
for (const [n, p] of Object.entries(res.variants)) {
  const t = p.typical;
  console.log(n.slice(0, 58).padEnd(58), 'n', String(t.complete).padStart(3), '| fav', String(p.favorable.net).padStart(7), '| typ', String(t.net).padStart(7), `(${t.expectancy}/tr, 90% ${JSON.stringify(p.ci90PerTrade)})`, '| str', String(p.stressed.net).padStart(7), '| win', t.winRate, 'PF', t.profitFactor, 'DD', t.maxDrawdown, '| halves', p.firstHalf, p.secondHalf, '| exTop1', p.perTradeExTop1, 'med', p.medianPerTrade, 'boot', JSON.stringify(p.bootstrap90PerTrade), 'dev/val', p.devPerTrade, p.validationPerTrade);
}
console.log(res.avgWindowAgreement);
