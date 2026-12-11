// Daily-chart breakout ("TAG pattern", owner Dec 11 2026: "This is all we need").
// Pattern on CLOSED daily candles: a base (double bottom or higher lows) over the last weeks, then one strong green
// breakout day. Pure functions: the backtest (.github/scripts/dbo-bt.mjs) and the live scanner use the same code.
export const DBO_VERSION = 'dbo-v1';
export const DBO = {
  minMc: 10e6,        // market cap at the breakout close (owner: bigger coins, $10M+)
  look: 60,           // days of history the base is looked for in
  minHist: 30,        // need at least this many daily candles before the breakout day
  dbTol: 0.15,        // double bottom: two lows within 15% of each other
  dbGap: 10,          // ... at least 10 days apart
  dbBounce: 0.25,     // ... with a 25%+ bounce between them
  dayUp: 0.15,        // breakout day closes 15%+ over the prior close
  closePos: 0.6,      // ... in the top 40% of its own range (strong close, not a wick)
  volX: 1.5,          // ... on 1.5x the 20-day average volume
  hiDays: 10,         // ... and closes above the highest close of the prior 10 days
  maxFromLow: 3.0,    // not chasing: close at most 3x the base low
  base: 'either',     // 'double' | 'higher' | 'either'
};
// Same pattern on shorter charts (owner Dec 11: "do the same thing several times a day"). Windows are in candles.
export const DBO_TF = {
  day: {},
  h4: {wkBars: 42, look: 90, minHist: 45, dbGap: 12, hiDays: 12, dayUp: 0.08, minMc: 10e6},
  h1: {wkBars: 168, look: 96, minHist: 48, dbGap: 12, hiDays: 12, dayUp: 0.05, minMc: 10e6},
};
export const dboParams = (tf, extra = {}) => ({...DBO, ...(DBO_TF[tf] || {}), ...extra});
// Group 1h candles into 4h candles (UTC 0/4/8/...).
export function toH4(h1) { const out = []; for (const b of h1) { const k = Math.floor(b.t / 14400) * 14400; const x = out[out.length - 1]; if (x && x.t === k) { x.h = Math.max(x.h, b.h); x.l = Math.min(x.l, b.l); x.c = b.c; x.v += b.v; } else out.push({t: k, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v}); } return out; }
const avg = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
// rows: [{t (sec, day start UTC), o, h, l, c, v}] ascending. supply: tokens (MC = price * supply). Checks the candle at index i.
export function dboSignal(rows, i, supply, P = DBO) {
  if (i < P.minHist) return null;
  const d = rows[i], prev = rows[i - 1];
  const mc = supply ? d.c * supply : null;
  if (P.minMc && !(mc >= P.minMc)) return null;
  if (!(d.c >= prev.c * (1 + P.dayUp))) return null;
  const rng = d.h - d.l; if (!(rng > 0) || (d.c - d.l) / rng < P.closePos) return null;
  const vAvg = avg(rows.slice(Math.max(0, i - 20), i).map(r => r.v));
  if (P.volX && !(d.v >= P.volX * vAvg)) return null;
  const hiC = Math.max(...rows.slice(Math.max(0, i - P.hiDays), i).map(r => r.c));
  if (!(d.c > hiC)) return null;
  const win = rows.slice(Math.max(0, i - P.look), i);
  // swing lows (daily pivot, 2 days each side)
  const piv = [];
  for (let k = 2; k < win.length - 2; k++) { const l = win[k].l; if (l <= win[k - 1].l && l <= win[k - 2].l && l <= win[k + 1].l && l <= win[k + 2].l) piv.push({k, l}); }
  const baseLow = Math.min(...win.map(r => r.l));
  if (d.c > baseLow * P.maxFromLow) return null;
  // double bottom: the two lowest swing lows, close in price, far apart in time, with a real bounce between them
  let dbl = null;
  const sorted = [...piv].sort((a, b) => a.l - b.l);
  for (let x = 0; x < sorted.length && !dbl; x++) for (let y = x + 1; y < sorted.length; y++) {
    const a = sorted[x], b = sorted[y]; if (b.l > a.l * (1 + P.dbTol)) break;
    if (Math.abs(a.k - b.k) < P.dbGap) continue;
    const [k1, k2] = a.k < b.k ? [a.k, b.k] : [b.k, a.k];
    const mid = Math.max(...win.slice(k1, k2 + 1).map(r => r.h));
    if (mid >= Math.max(a.l, b.l) * (1 + P.dbBounce)) { dbl = {low1: win[k1].l, low2: win[k2].l, neck: mid, daysAgo: win.length - k1}; break; }
  }
  // higher lows: the last 3 swing lows each higher than the one before
  const last3 = piv.slice(-3);
  const higher = last3.length === 3 && last3[0].l < last3[1].l && last3[1].l < last3[2].l;
  const ok = P.base === '__none' ? true : P.base === 'double' ? !!dbl : P.base === 'higher' ? higher : (!!dbl || higher);
  if (!ok) return null;
  // old ceiling: the highest high in the look-back window that is still above today's close (TAG: ~$99M)
  const ceil = Math.max(...win.map(r => r.h));
  const res = ceil > d.c * 1.03 ? ceil : null;
  // every-timeframe read (owner Dec 11: "live, one day, one hour, one week ... all time"). Uses all history up to i.
  const all = rows.slice(0, i + 1), ath = Math.max(...all.map(r => r.h)), atl = Math.min(...all.map(r => r.l));
  const pivH = []; for (let k = 2; k < i - 1; k++) { const h = rows[k].h; if (h >= rows[k - 1].h && h >= rows[k - 2].h && h >= rows[k + 1].h && h >= (rows[k + 2]?.h ?? 0)) pivH.push(h); }
  const above = pivH.filter(h => h > d.c * 1.03); const nextCeil = above.length ? Math.min(...above) : null;
  const room = nextCeil ? nextCeil / d.c - 1 : null; // null = blue sky (no old ceiling above)
  const athPos = ath > atl ? (d.c - atl) / (ath - atl) : null;
  const per = P.wkBars || 7; const lowOf = (a, b) => Math.min(...rows.slice(Math.max(0, a), Math.max(0, b)).map(r => r.l).concat([Infinity]));
  const wkUp = lowOf(i - per + 1, i + 1) > lowOf(i - 4 * per + 1, i - per + 1); // this week's low above the 3 weeks before
  if (P.minRoom != null && room != null && room < P.minRoom) return null;
  if (P.needWkUp && !wkUp) return null;
  if (P.maxAthPos != null && athPos != null && athPos > P.maxAthPos) return null;
  return {v: DBO_VERSION, t: d.t, res, room, nextCeil, athPos, wkUp, close: d.c, mc, dayUp: d.c / prev.c - 1, volX: vAvg ? d.v / vAvg : null, baseLow, dbl, higher,
    dayLow: d.l, supportLow: Math.min(d.l, ...rows.slice(i - 3, i).map(r => r.l))};
}
// Exits (owner rules): stop under support capped at -cap; once +beAt, floor at entry*(1+be); third off at +tp1;
// the rest trails `trail` from the peak. No time exit. Bars: [{t,o,h,l,c}] after entry. Pessimistic in a bar: stop first.
export function dboExit(entry, stopPx, bars, X, res = null) {
  // owner exit (TAG, Dec 11): half off early at +halfAt, the rest sold just under the old ceiling (res * resK); no ceiling -> trail
  const tgt = X.resK && res ? res * X.resK : null;
  let peak = entry, stop = stopPx, sold = 0, got = 0, tookTp = false; const ev = [];
  for (const b of bars) {
    if (b.l <= stop) { const px = Math.min(stop, b.o); got += (1 - sold) * px / entry; ev.push(['stop', b.t, px]); return {ret: got - 1, ev, open: false}; }
    peak = Math.max(peak, b.h);
    if (tgt && tgt > entry * 1.02 && b.h >= tgt) { if (!tookTp && X.halfAt && tgt >= entry * (1 + X.halfAt)) { tookTp = true; sold = 0.5; got += 0.5 * (1 + X.halfAt); } got += (1 - sold) * tgt / entry; ev.push(['ceiling', b.t, tgt]); return {ret: got - 1, ev, open: false}; }
    if (!tookTp && X.halfAt && b.h >= entry * (1 + X.halfAt)) { tookTp = true; sold = 0.5; got += 0.5 * (1 + X.halfAt); ev.push(['half', b.t]); }
    if (!tookTp && X.tp1 && b.h >= entry * (1 + X.tp1)) { tookTp = true; sold = X.tp1Frac; got += X.tp1Frac * (1 + X.tp1); ev.push(['tp1', b.t]); }
    if (peak >= entry * (1 + X.beAt)) stop = Math.max(stop, entry * (1 + X.be));
    if (X.trailFrom != null && peak >= entry * (1 + X.trailFrom)) stop = Math.max(stop, peak * (1 - X.trail));
    if (X.tpAll && b.h >= entry * (1 + X.tpAll)) { got += (1 - sold) * (1 + X.tpAll); ev.push(['tpAll', b.t]); return {ret: got - 1, ev, open: false}; }
  }
  const last = bars.length ? bars[bars.length - 1].c : entry;
  return {ret: got + (1 - sold) * last / entry - 1, ev, open: true};
}

// qbb-v1 (owner Dec 11 "fix the bot so it would trade like I did"): QUIET BASE then VOLUME BREAKOUT on 1h candles, caught
// within the hour (TAG: fires 03:00 UTC Dec 11 at $68.5M, an hour before the owner's $81.9M buy). Backtest Dec 11 (200
// coins, 3% cost): best setting +$0.55/trade on 183 but all from the first half (2nd half -$0.41), median setting -$0.70.
// Plain late buys (25%+ over the 6h low) lost -$0.65..-$1.20 on ~1,000+. PAPER ONLY.
export const QBB = {baseH: 24, baseRange: 0.2, baseSwing: 0.03, volX: 20, brk: 0.10, closePos: 0.35, maxLag: 2, minMc: 1e6};
const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
export function qbbSignal(H, i, supply, P) {
  for (let lag = 0; lag <= (P.maxLag || 0); lag++) { const s = qbb1(H, i, supply, P, lag); if (s) return {...s, lag}; } return null;
}
function qbb1(H, i, supply, P, lag) {
  if (i < P.baseH + 1 + lag) return null;
  const b = H.slice(i - lag - P.baseH, i - lag), d = H[i];
  const bHi = Math.max(...b.map(x => x.h)), bLo = Math.min(...b.map(x => x.l));
  if (!(bLo > 0) || bHi / bLo - 1 > P.baseRange) return null;           // tight base
  const sw = med(b.map(x => (x.h - x.l) / x.c));                         // quiet hours
  if (sw > P.baseSwing) return null;
  const vMed = med(b.map(x => x.v)); if (!(vMed > 0)) return null;
  if (!(d.v >= P.volX * vMed)) return null;                              // volume explosion
  if (!(d.c >= bHi * (1 + P.brk))) return null;                          // closes clearly above the base
  if ((d.c - d.l) / Math.max(1e-12, d.h - d.l) < P.closePos) return null; // not a wick
  const mc = d.c * supply; if (!(mc >= P.minMc) || (P.maxMc && mc > P.maxMc)) return null;
  if (P.minVolUsd && d.v < P.minVolUsd) return null;
  return {t: d.t, mc, bHi, bLo, volX: d.v / vMed, up: d.c / bHi - 1, sw};
}
