// Exit-rule simulation on REAL historical 5-minute candles (no wallet, no signer, no network).
// node bot/sim/exit-sim.mjs candles.json outDir
// Same entries for every method; each method only changes how the position is sold. Costs, slippage, gaps and
// execution delay are charged; candle highs are never used as fill prices; when a stop and a target are both inside
// one candle the stop is assumed to come first (and the candle is counted as ambiguous).
import fs from 'node:fs';
const MAIN = import.meta.url === `file://${process.argv[1]}`;
const [IN = 'candles.json', OUT = 'sim-out'] = MAIN ? process.argv.slice(2) : [];
const BAR = 5 * 60e3, SIZE = 10, FEE_SIDE = 0.0035, NET_FEE = 0.02, MAX_OBS = 48 * 12; // 48 h observation window
const SCEN = {favorable: {slip: 0.003, stopSlip: 0.005, delay: false}, typical: {slip: 0.008, stopSlip: 0.015, delay: false}, stressed: {slip: 0.015, stopSlip: 0.03, delay: true}};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

// ---- features known at entry (look-back only) ----
function hourBars(b, i) { const out = []; for (let k = i - 288; k + 12 <= i; k += 12) { if (k < 0) continue; const s = b.slice(k, k + 12); out.push({h: Math.max(...s.map(x => x[2])), l: Math.min(...s.map(x => x[3]))}); } return out; }
function features(b, i) {
  const hr = hourBars(b, i), hrRange = med(hr.slice(-20).map(x => (x.h / x.l - 1) * 100));
  const noise = med(b.slice(i - 36, i).map(x => (x[2] / x[3] - 1) * 100)); // median 5-min range, last 3 h
  return {hrRange, noise};
}
// ---- identical entries ----
const sma = (b, i, n) => { let s = 0; for (let k = i - n + 1; k <= i; k++) s += b[k][4]; return s / n; };
function entries(coin, kind) {
  const b = coin.bars, out = []; let last = -1e9;
  for (let i = 300; i < b.length - 13; i++) {
    if (b[i][0] - last < 12 * 3.6e6) continue; // one observation per coin per 12 h (less overlap)
    if (b[i + 1][0] - b[i][0] > 30 * 60e3) continue; // data gap
    let ok;
    if (kind === 'random') ok = rnd() < 1 / 60;
    else if (kind === 'dip') { // diagnostic: buy a pullback that has started to turn (opposite of chasing the hour's rise)
      const c = b[i][4], s = sma(b, i, 48), dn = c < s * 0.95, turn = c > b[i][1] && b[i - 1][4] > b[i - 1][1] && c > b[i - 2][4];
      ok = dn && turn;
    }
    else { // momentum entry similar to the live "up this hour + trend" gates
      const c = b[i][4], up1h = c > b[i - 12][4], trend = c > sma(b, i, 12) && sma(b, i, 12) > sma(b, i - 6, 12);
      const hi24 = Math.max(...b.slice(i - 288, i).map(x => x[2])), notPumped = c < hi24 * 0.97 || c > hi24 * 1.0; // either a pullback or a fresh high
      const vol = b.slice(i - 12, i + 1).reduce((s, x) => s + x[5], 0), volPrev = b.slice(i - 24, i - 12).reduce((s, x) => s + x[5], 0);
      ok = up1h && trend && notPumped && vol > volPrev;
    }
    if (ok) { out.push(i); last = b[i][0]; }
  }
  return out;
}
// ---- methods ----
const M = {};
const base = {beFloor: 1.005, halfLock: false, armPct: () => 8, stopPct: (f) => clamp(2.5 * (f.noise || 4), 2, 10), tp1: () => 15, trail: () => 12, minGain: 'existing', proxy: null};
M['A original (4:12 AM rules)'] = {...base};
M['B + half-gain lock from +8%'] = {...base, halfLock: true};
M['C + break-even +1.5%'] = {...base, halfLock: true, beFloor: 1.015};
M['D C + earlier lock on calm coins'] = {...M['C + break-even +1.5%'], armPct: f => f.hrRange ? clamp(f.hrRange, 4, 8) : 8};
M['E C + volatility-sized first stop'] = {...M['C + break-even +1.5%'], stopPct: f => f.hrRange ? clamp(1.5 * f.hrRange, 3, 10) : 10};
M['F C + volatility-sized partial target'] = {...M['C + break-even +1.5%'], tp1: f => f.hrRange ? clamp(2 * f.hrRange, 8, 15) : 15};
const J = {...M['C + break-even +1.5%'], armPct: M['D C + earlier lock on calm coins'].armPct, stopPct: M['E C + volatility-sized first stop'].stopPct, tp1: M['F C + volatility-sized partial target'].tp1};
M['J combined (live for new trades)'] = J;
M['I1 J with 8% trail'] = {...J, trail: () => 8};
M['I2 J with 16% trail'] = {...J, trail: () => 16};
M['I3 J with volatility trail (3x hourly range, 6-20%)'] = {...J, trail: f => f.hrRange ? clamp(3 * f.hrRange, 6, 20) : 12};
M['W1 J, swing lock 1.5x hourly swing'] = {...J, swingK: 1.5};
M['W2 J, swing lock 2x hourly swing'] = {...J, swingK: 2};
M['W3 J, swing lock 1.5x, only swing >= 4%'] = {...J, swingK: 1.5, swingMin: 4};
M['W4 J, lock a third of the gain (not half)'] = {...J, lockFrac: 1 / 3};
M['W5 J, swing lock 1x hourly swing'] = {...J, swingK: 1};
M['X1 J, volatility activation (lock arms at 2x hourly swing, 4-12%)'] = {...J, armPct: f => f.hrRange ? clamp(2 * f.hrRange, 4, 12) : 8};
M['X2 J, runner: half at the target, rest on a 20% trail'] = {...J, tpFrac: 0.5, trail: () => 20};
M['X3 J, runner: a third at the target, rest on a 3x-swing trail (6-20%)'] = {...J, trail: f => f.hrRange ? clamp(3 * f.hrRange, 6, 20) : 12};
M['K2 J, partial sale on % only (no $ minimum)'] = {...J, minGain: 'pct'};
M['K3 J, partial sale if its own net profit >= $0.10'] = {...J, minGain: 'net'};
M['K4 J, sell ALL when the partial would be too small'] = {...J, minGain: 'fullExit'};
M['V1 J with a fixed -10% stop (cap)'] = {...J, stopPct: () => 10};
M['H0 benchmark: hold 48 h, no stop, no target'] = {...base, stopPct: () => 99, armPct: () => 1e9, tp1: () => 1e9, trail: () => 99};
M['G J + momentum-proxy exit (sell all)'] = {...J, proxy: 'sell'};
M['L J + momentum-proxy reduce half, then sell'] = {...J, proxy: 'reduce'};

function simulate(coin, i0, m, sc) {
  const b = coin.bars, f = features(b, i0), ent = b[i0 + 1][1] * (1 + sc.slip); // buy at next candle's open
  const cost = SIZE + SIZE * FEE_SIDE + NET_FEE; let qty = SIZE / ent, out = 0, costs = SIZE * FEE_SIDE + NET_FEE;
  const stopPct = m.stopPct(f), arm = m.armPct(f), tp1 = m.tp1(f), trail = m.trail(f);
  let lastLvl = null, stop = ent * (1 - stopPct / 100), peak = ent, half = false, reduced = false, mfe = 0, mae = 0, amb = 0, parts = 0, why = null, endI = null;
  const sell = (frac, px, i, w) => { const q = qty * frac, gross = q * px, fee = gross * FEE_SIDE + NET_FEE; out += gross - fee; costs += fee; qty -= q; parts++; if (qty <= 1e-12 || frac >= 1) { why = w; endI = i; } };
  const fillStop = (i, lvl) => { const bar = b[i]; let px = Math.min(lvl, bar[1]); if (sc.delay && b[i + 1]) px = Math.min(px, b[i + 1][1]); return px * (1 - sc.stopSlip); };
  for (let i = i0 + 1; i < Math.min(b.length, i0 + 1 + MAX_OBS); i++) {
    const [t, o, h, l, c] = b[i];
    mfe = Math.max(mfe, (h / ent - 1) * 100); mae = Math.min(mae, (l / ent - 1) * 100);
    // stop level from what was known BEFORE this candle
    let lvl = stop;
    if (peak >= ent * (1 + arm / 100)) { lvl = Math.max(lvl, ent * m.beFloor); if (m.halfLock) { const lock = ent * (1 + (peak / ent - 1) * (m.lockFrac ?? 0.5));
      // swing lock (Dec 3 PQC review): on coins that swing a lot, allow a pullback of k x the hourly swing from the peak
      // instead of the half-gain lock, never under the break-even floor. Looser only when the swing is big.
      const sw = m.swingK && f.hrRange && f.hrRange >= (m.swingMin ?? 0) ? peak * (1 - m.swingK * f.hrRange / 100) : null;
      lvl = Math.max(lvl, sw != null ? Math.min(lock, sw) : lock, sw != null ? 0 : peak * (1 - trail / 100)); } }
    if (half) lvl = Math.max(lvl, ent * m.beFloor, peak * (1 - trail / 100));
    const tgt = ent * (1 + tp1 / 100), tHit = !half && h >= tgt * 1.003;
    lastLvl = lvl;
    if (l <= lvl) { if (tHit) amb++; sell(1, fillStop(i, lvl), i, lvl >= ent ? 'protective stop (gain locked)' : 'stop loss'); break; }
    if (tHit) {
      const gainUsd = qty * tgt - SIZE - 0.1, third = qty / 3 * tgt, thirdNet = third * (1 - FEE_SIDE) - NET_FEE - (SIZE / 3 + costs / 3);
      const okMin = m.minGain === 'pct' ? true : m.minGain === 'net' ? thirdNet >= 0.10 : gainUsd >= Math.max(1, SIZE * 0.1);
      if (okMin) { sell(m.tpFrac ?? 1 / 3, tgt * (1 - sc.slip), i, null); half = true; }
      else if (m.minGain === 'fullExit') { sell(1, tgt * (1 - sc.slip), i, 'target hit, too small to split: sold all'); break; }
    }
    // momentum proxy (stand-in for confidence-based selling; uses only closes up to this candle)
    if (m.proxy && i - i0 > 12 && c > ent * 1.02) {
      const weak = c < sma(b, i, 12) && sma(b, i, 12) < sma(b, i - 6, 12) && c < b[i - 12][4] * 0.97;
      if (weak && m.proxy === 'sell') { sell(1, (b[i + 1]?.[1] ?? c) * (1 - sc.slip), i, 'momentum proxy exit'); break; }
      if (weak && m.proxy === 'reduce') { if (!reduced) { sell(0.5, (b[i + 1]?.[1] ?? c) * (1 - sc.slip), i, null); reduced = true; } else if (c < b[i - 24][4] * 0.95) { sell(1, (b[i + 1]?.[1] ?? c) * (1 - sc.slip), i, 'momentum proxy exit'); break; } }
    }
    peak = Math.max(peak, h);
  }
  const open = !why; const lastC = b[Math.min(b.length - 1, i0 + MAX_OBS)][4];
  const value = out + (open ? qty * lastC * (1 - FEE_SIDE) - (qty > 0 ? NET_FEE : 0) : 0);
  const pnl = value - SIZE - (SIZE * FEE_SIDE + NET_FEE);
  return {coin: coin.symbol, mint: coin.mint, at: b[i0][0], open, why: why || 'still open at end of window', pnl, mfe, mae, amb, parts, costs,
    endI: endI ?? null, exitLvl: why ? lastLvl : null, holdMin: ((endI ?? Math.min(b.length - 1, i0 + MAX_OBS)) - i0) * 5, stopPct, arm, tp1, trail, hrRange: f.hrRange, captured: mfe > 0 ? (pnl / SIZE * 100) / mfe : null};
}
function stats(rs) {
  const done = rs.filter(r => !r.open), w = done.filter(r => r.pnl > 0), l = done.filter(r => r.pnl <= 0), sum = a => a.reduce((s, r) => s + r.pnl, 0);
  let eq = 0, pk = 0, dd = 0; for (const r of [...done].sort((a, b) => a.at - b.at)) { eq += r.pnl; pk = Math.max(pk, eq); dd = Math.min(dd, eq - pk); }
  const avg = (a, k) => a.length ? a.reduce((s, r) => s + r[k], 0) / a.length : null;
  return {complete: done.length, openAtEnd: rs.length - done.length, openPnl: +sum(rs.filter(r => r.open)).toFixed(2), net: +sum(done).toFixed(2), winRate: done.length ? +(w.length / done.length * 100).toFixed(1) : null,
    avgWin: w.length ? +(sum(w) / w.length).toFixed(3) : null, avgLoss: l.length ? +(sum(l) / l.length).toFixed(3) : null, profitFactor: sum(l) ? +(sum(w) / -sum(l)).toFixed(2) : null,
    expectancy: done.length ? +(sum(done) / done.length).toFixed(3) : null, maxDrawdown: +dd.toFixed(2), avgMfePct: +(avg(done, 'mfe') || 0).toFixed(2), avgMaePct: +(avg(done, 'mae') || 0).toFixed(2),
    givebackPct: +(avg(done, 'mfe') - (avg(done, 'pnl') || 0) / SIZE * 100).toFixed(2), avgHoldMin: Math.round(avg(done, 'holdMin') || 0), costs: +done.reduce((s, r) => s + r.costs, 0).toFixed(2),
    ambiguousCandles: done.reduce((s, r) => s + r.amb, 0), stopOuts: done.filter(r => /stop loss/.test(r.why)).length, missedBig: done.filter(r => r.mfe >= 20 && r.pnl / SIZE * 100 < 5).length};
}
export {M, J, SCEN, simulate, stats, features, sma, hourBars, med, clamp, SIZE};
export function setSeed(v) { seed = v; }
export function rand() { return rnd(); }
// ---- run ----
if (MAIN) {
fs.mkdirSync(OUT, {recursive: true});
const data = JSON.parse(fs.readFileSync(IN, 'utf8'));
const coins = data.coins.filter(c => c.bars.length >= 400);
const res = {at: new Date().toISOString(), candlesFrom: new Date(data.at).toISOString(), coins: coins.length, barMin: 5, size: SIZE, feeSide: FEE_SIDE, netFee: NET_FEE, scenarios: SCEN, results: {}};
const rows = [];
for (const kind of ['momentum', 'random', 'dip']) {
  seed = 12345; const E = coins.map(c => ({c, idx: entries(c, kind)}));
  const nEntries = E.reduce((s, e) => s + e.idx.length, 0);
  res.results[kind] = {entries: nEntries, coinsWithEntries: E.filter(e => e.idx.length).length, methods: {}};
  for (const [name, m] of Object.entries(M)) {
    const per = {};
    for (const [sn, sc] of Object.entries(SCEN)) {
      const rs = E.flatMap(e => e.idx.map(i => simulate(e.c, i, m, sc)));
      per[sn] = stats(rs);
      if (sn === 'typical') for (const r of rs) rows.push({entry: kind, method: name, ...r, at: new Date(r.at).toISOString()});
      if (sn === 'typical') { // by coin (typical execution)
        const byCoin = {}; for (const r of rs) (byCoin[r.coin] ||= []).push(r);
        per.byCoinTop = Object.entries(byCoin).map(([k, v]) => ({coin: k, n: v.length, net: +v.filter(x => !x.open).reduce((s, x) => s + x.pnl, 0).toFixed(2)})).sort((a, b) => b.net - a.net);
        // half-samples (first vs second half of the entries in time) as a simple holdout check
        const srt = [...rs].sort((a, b) => a.at - b.at), mid = srt.length >> 1;
        per.firstHalf = stats(srt.slice(0, mid)); per.secondHalf = stats(srt.slice(mid));
      }
    }
    res.results[kind].methods[name] = per;
  }
}
fs.writeFileSync(OUT + '/sim-results.json', JSON.stringify(res, null, 1));
const keys = ['entry', 'method', 'coin', 'mint', 'at', 'open', 'why', 'pnl', 'mfe', 'mae', 'holdMin', 'stopPct', 'arm', 'tp1', 'trail', 'hrRange', 'parts', 'costs', 'amb'];
fs.writeFileSync(OUT + '/sim-positions.csv', keys.join(',') + '\n' + rows.map(r => keys.map(k => typeof r[k] === 'number' ? +r[k].toFixed(4) : JSON.stringify(r[k] ?? '')).join(',')).join('\n'));
// console summary
for (const kind of Object.keys(res.results)) {
  console.log(`\n== ${kind} entries: ${res.results[kind].entries} on ${res.results[kind].coinsWithEntries} coins (typical | stressed net) ==`);
  for (const [name, per] of Object.entries(res.results[kind].methods)) { const t = per.typical, s = per.stressed;
    console.log(name.padEnd(52), 'n', String(t.complete).padStart(3), 'net', String(t.net).padStart(7), 'win%', String(t.winRate).padStart(5), 'PF', String(t.profitFactor).padStart(5), 'avgW', t.avgWin, 'avgL', t.avgLoss, 'give', t.givebackPct, '| stressed', s.net, '| halves', per.firstHalf.net, per.secondHalf.net); }
}
}
