// Frozen exit policies (xs-v1), shared by the bot threads (funded-entry exit shadow + comparison log) and the server
// (parked-coin comparison records). Moved here unchanged from steady.mjs on Dec 4 so the server can run the SAME
// policies on parked coins. Paper only: nothing here sells anything.
// ONE cost schedule (c1, Dec 4), measured on 52 funded round trips against 5-min market prices: 2.72% of capital
// (median 2.0%); buy side alone median +1.11% above market. Schedule: 1.35% per SIDE (buy and sell) + $0.01 network
// per transaction = 2.7% + $0.02 per round trip. A paper entry at a MARKET price pays the buy side (buyCost); an
// entry at a real fill price (funded exit shadow) already contains it. Before Dec 4 (xs-v1) only 1.5% + $0.002 per
// sale was charged, so paper entries at market prices were ~1.2% too cheap.
export const XS_VERSION = 'xs-v1c', XS_COST = 0.0135, XS_NET = 0.01, XS_HORIZON = 24 * 3.6e6, COST_SCHEDULE = 'c1: 1.35%/side + $0.01/tx';
export const XS_POL = {
  J: {},                                                        // live incumbent: half-gain lock from the arm level, a third at the target, then 12% trail
  W3: {swingK: 1.5, swingMin: 4},                               // lock may give back 1.5x hourly swing (never under break-even) when the swing is 4%+
  X2: {tpFrac: 0.5, trail: 20},                                 // runner: half at the target, rest on a 20% trail (whole position must stay >= break-even)
  CONF1: {confExit: 45, confKeep: 75},                          // after the lock arms: sell all if confidence v2 < 45; keep only 1/3 of the gain if >= 75
  TF1: {byTf: true},                                            // scalp: arm 4%, keep 2/3 of gain; intraday: J; day/swing: arm 10%, keep 1/3, 15% trail
  HYB1: {swingK: 1.5, swingMin: 4, confExit: 45, runnerMin: 7}, // W3 lock + CONF1 deterioration exit + runner (half) only if the position is $7+
};
export function xsNewPol(base) {
  const pol = {}; const bc = base.buyCost ? base.size * base.buyCost + XS_NET : 0;
  for (const k of Object.keys(XS_POL)) pol[k] = {qty: (base.size - bc) / base.entry, out: 0, costs: bc, peak: base.entry, stop: base.stop, half: false, done: false, sales: 0, why: null};
  return pol;
}
export function xsSell(x, frac, px, why, t) { const q = x.qty * frac, g = q * px, c = g * XS_COST + XS_NET; x.out += g - c; x.costs += c; x.qty -= q; x.sales++; if (frac >= 1 || x.qty <= 1e-12) { x.done = true; x.why = why; x.exitPx = px; x.exitAt = t; } }
// One price step for every policy of one paper position. conf = confidence v2 now (null = unknown: CONF1/HYB1 then act like their base).
export function xsStepPure(xs, price, prev, conf, t) {
  const e = xs.entry;
  for (const [k, x] of Object.entries(xs.pol)) { if (x.done) continue; const P = XS_POL[k];
    let arm = xs.arm, keep = 0.5, trail = P.trail ?? 12;
    if (P.byTf) { if (xs.cls === 'scalp') { arm = 4; keep = 2 / 3; } else if (xs.cls === 'day' || xs.cls === 'swing') { arm = 10; keep = 1 / 3; trail = 15; } }
    const cap = 1 + Math.max(1.5, Math.min(4, xs.hr || 4)) / 100; x.peak = Math.max(x.peak, prev ? Math.min(price, prev * cap) : price);
    if (P.confKeep && conf != null && conf >= P.confKeep) keep = Math.min(keep, 1 / 3);
    let lvl = x.stop;
    if (x.peak >= e * (1 + arm / 100)) { lvl = Math.max(lvl, e * 1.015); let lock = e * (1 + (x.peak / e - 1) * keep);
      if (P.swingK && xs.hr >= P.swingMin) lock = Math.min(lock, Math.max(e * 1.015, x.peak * (1 - P.swingK * xs.hr / 100)));
      lvl = Math.max(lvl, lock);
      if (P.confExit && conf != null && conf < P.confExit && price > e * 1.015) { xsSell(x, 1, price, 'confidence fell under ' + P.confExit, t); continue; } }
    if (x.half) lvl = Math.max(lvl, e * 1.015, x.peak * (1 - trail / 100));
    x.stop = Math.max(x.stop, lvl); // never lowered
    if (price <= x.stop) { xsSell(x, 1, price, x.stop >= e ? 'lock/trail' : 'stop', t); continue; }
    if (!x.half && price >= e * (1 + xs.tp1 / 100)) { const frac = P.runnerMin && xs.size < P.runnerMin ? 1 : (P.tpFrac ?? 1 / 3);
      const gain = x.qty * price - xs.size; if (frac >= 1 || gain >= Math.max(1, xs.size * 0.1)) { xsSell(x, frac, price, frac >= 1 ? 'target (too small to split)' : null, t); x.half = true; } }
  }
}
// Net result of each policy at the end (open policies are marked to market after one modeled sale).
export function xsClose(xs, price) {
  const nets = {};
  for (const [k, x] of Object.entries(xs.pol)) { x.net = x.out + (x.done ? 0 : x.qty * price * (1 - XS_COST) - XS_NET) - xs.size; x.openAtHorizon = !x.done; nets[k] = Math.round(x.net * 1000) / 1000; }
  return nets;
}
// ---- Comparison log (cmp-v1, owner-approved consolidation, Dec 4) ----
// One record per coin every 60 min (not while holding; 60 not 30 to keep the free 25 MiB store safe): every model's score at that SAME moment, then the SAME outcome
// rules for all of them: price change at fixed horizons, a +10%-before-5% race, and the six frozen exit policies above
// on a $10 paper position with the live J exit plan (stop/arm/target sized to the coin's swing, stop capped at -10%).
export const CMP_VERSION = 'cmp-v1c', CMP_EVERY = 60 * 60e3, CMP_SIZE = 10, CMP_H = [15, 30, 60, 240, 360, 720, 1440];
export function cmpNew({t, price, plan, scores, meta}) {
  const base = {entry: price, size: CMP_SIZE, stop: price * (1 - plan.stopPct / 100), arm: plan.arm, tp1: plan.tp1, hr: plan.hr ?? null, cls: plan.cls || 'intraday', buyCost: plan.effEntry ? 0 : XS_COST}; // market-price entry pays the buy side; a real fill already did
  return {id: t + ':' + (meta.mint || '').slice(0, 6), v: CMP_VERSION, xsv: XS_VERSION, at: t, price, ...meta, scores, plan, ...base, pol: xsNewPol(base), h: {}, max: price, min: price, race: null, done: false};
}
export function cmpStep(r, price, prev, conf, t) {
  if (r.done) return false;
  r.max = Math.max(r.max, price); r.min = Math.min(r.min, price);
  const mins = (t - r.at) / 60e3, pct = v => Math.round((v / r.price - 1) * 1000) / 10;
  for (const m of CMP_H) if (r.h[m] == null && mins >= m) r.h[m] = pct(price);
  if (!r.race && (price >= r.price * 1.10 || price <= r.price * 0.95)) r.race = {res: price >= r.price * 1.10 ? 'win' : 'loss', min: Math.round(mins)};
  xsStepPure(r, price, prev, conf, t);
  if (t - r.at >= XS_HORIZON) { r.done = true; r.nets = xsClose(r, price); r.maxPct = pct(r.max); r.minPct = pct(r.min); if (!r.race) r.race = {res: 'flat', min: null, end: pct(price)}; return true; }
  return false;
}
// Compact settled record (what is kept and archived).
export function cmpCompact(r) {
  return {id: r.id, v: r.v, xsv: r.xsv, at: r.at, coin: r.coin, mint: r.mint, src: r.src, price: r.price, scores: r.scores, blocked: r.blocked ?? null, funded: r.funded ?? false,
    plan: r.plan, dem: r.dem ?? null, h: r.h, maxPct: r.maxPct, minPct: r.minPct, race: r.race, nets: r.nets,
    exits: Object.fromEntries(Object.entries(r.pol).map(([k, x]) => [k, {why: x.why, sales: x.sales, exitMin: x.exitAt ? Math.round((x.exitAt - r.at) / 60e3) : null}]))};
}

// ---- Point-in-time demand snapshot (dem-v1, Dec 4; ChatGPT review priority 2) ----
// What the FREE providers we already call return about buyers, sellers, holders and organic activity, copied at the
// moment of a comparison record (never rebuilt later). Jupiter tokens/v2 (shared info feed, <=45 s old) and the
// DexScreener pair we already poll for prices. Every numeric field present is kept, so the inventory is measured, not
// assumed. Unique buyers = Jupiter numNetBuyers/numTraders only if Jupiter sends them; transaction counts are kept as
// counts and never relabelled as buyers.
export const DEM_VERSION = 'dem-v1';
const DEM_TOP = ['holderCount', 'organicScore', 'liquidity', 'mcap', 'fdv', 'usdPrice', 'circSupply', 'totalSupply', 'ctLikes', 'smartCtLikes'];
const numOnly = o => { const r = {}; for (const [k, v] of Object.entries(o || {})) { const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '' && !isNaN(+v) ? +v : null; if (n != null && Number.isFinite(n)) r[k] = Math.round(n * 1e4) / 1e4; } return r; };
export function demandSnap(t, at = Date.now()) {
  if (!t) return null;
  const d = {v: DEM_VERSION, at};
  for (const k of DEM_TOP) if (t[k] != null && Number.isFinite(+t[k])) d[k] = +t[k];
  if (t.organicScoreLabel) d.organicLabel = t.organicScoreLabel;
  if (t.launchpad) d.launchpad = String(t.launchpad).slice(0, 24); if (t.graduatedAt) d.graduatedAt = Date.parse(t.graduatedAt) || null;
  if (t.updatedAt) d.providerAt = Date.parse(t.updatedAt) || null;
  const a = t.audit || {}; d.audit = numOnly({top10: a.topHoldersPercentage, devPct: a.devBalancePercentage, devMints: a.devMints}); if (a.isSus != null) d.audit.sus = !!a.isSus;
  for (const w of ['5m', '1h', '6h']) if (t['stats' + w]) d['s' + w] = numOnly(t['stats' + w]); // 24h left out to save store space
  if (t._ds) d.ds = t._ds; // DexScreener: txns (buys/sells counts), volume, priceChange, liquidity, as returned
  return d;
}
