// Shared idle-watch pool v2 (ChatGPT watch-pool review, Dec 3 11:20 PM CT). Pure logic; bot/server.mjs applies it.
//
// A rotating (bounce) coin stays on the hunt list, but its full bot thread is PARKED while it is clearly nowhere near a buy.
// While parked, the server keeps watching it centrally (shared price, candles, coin info, discovery score: no thread). It
// WAKES (thread started again, same state file, so all learning is kept) on any sign of a developing setup.
// The pool never buys and never decides a buy: every buy still goes through the bot thread's full rules. A wake reason is
// only "this coin deserves an authoritative look"; it gives no favourable buy treatment.
//
// Never parked (financially active): open trade, buying, unresolved transaction, sell in progress, a live cash reservation,
// or ownership of the coin not (yet) with this bot. Owner and screener bots are not parked.
//
// v1 -> v2:
//  * park also looks at confidence DIRECTION (a rising coin is "developing" and keeps its thread) and at replacement
//    pressure (a falling, weak coin parks after 5 min when a parked coin with a wake signal is waiting for a slot)
//  * earlier wake signals from closed hourly candles and Jupiter coin stats (higher low, breakout, support recovery,
//    volatility squeeze, volume acceleration, buyer participation, liquidity growth, easing sell pressure, relative strength,
//    rapid discovery-score improvement), not only "already up 3% / 8%"
//  * the v1 movement triggers are kept but stated exactly: POSITIVE moves only, current price vs the close of the closed
//    hourly candle ~1 h ago (and ~24 h ago). A big DROP never wakes as momentum; it can only wake as a "recovery check"
//    when a higher low or easing selling also shows (and the thread's rules then decide, unchanged)
//  * stratified recall probes (7 categories, round robin; the pick inside a category is uniformly random and its
//    probability is recorded) instead of always the longest-parked coin
export const POOL_VERSION = 'pool-v2';
export const P = {
  parkConf: 50,        // real buy confidence under this ...
  parkAfterMin: 10,    // ... continuously for this long (5 at memory level 1+, or when a stronger coin waits for a slot) ...
  minRunMin: 10,       // ... and the thread has run at least this long (it needs time to compute)
  fastParkMinRun: 5,   // replacement pressure: minimum run before an early park
  fastParkConf: 35,    // replacement pressure: only coins under this and not rising
  risingPts: 5,        // confidence up this many points over the last ~5 min = developing, keep the thread
  wakeScore: 50,       // wake: discovery score at/above this
  wakeSupportScore: 40,// wake: within reach of a support line (support part > 0) and score at/above this
  wakeMomentum: 3,     // wake: UP 3%+ vs the hourly close ~1 h ago (positive only)
  wakeDay: 8,          // wake: UP 8%+ vs the hourly close ~24 h ago (positive only)
  wakeScoreJump: 10,   // wake: discovery score up 10+ since the coin was parked
  wakeRelStrength: 3,  // wake: hourly change at least 3 points better than the market median
  maxWakesPerCheck: 3,
  probeEveryMin: 20,   // v1 was 30
  probeRunMin: 10,
};
const M = 60e3;

// ---------- features (point in time: closed hourly candles + the current price + current coin stats) ----------
// h1: [{t,o,h,l,c,v}] hourly candles, oldest first; the last one may still be forming (t + 1 h > now) and is ignored for
// structure. info: Jupiter tokens/v2 record (stats1h / stats6h / stats24h, liquidity). support: price of the nearest support
// line under the price (or null). mktCh1h: median hourly change of the qualified list.
export function features({h1 = [], price = null, t = Date.now(), info = null, support = null, ch1h = null, ch24h = null, mktCh1h = null, score = null, parkScore = null}) {
  const bars = h1.filter(b => b.t + 3.6e6 <= t), f = {};
  const n = bars.length, last = bars.slice(-12);
  const rng = b => b.c ? (b.h - b.l) / b.c * 100 : 0;
  if (n >= 4) {
    const [a, b, c] = bars.slice(-3);
    f.higherLow = a.l < b.l && b.l < c.l && (price == null || price > c.l) && c.c >= b.c * 0.99; // three rising lows, holding
    const prior = bars.slice(-8, -1); const hi = Math.max(...prior.map(x => x.h));
    f.breakout = price != null && prior.length >= 4 && price > hi * 1.005;
  }
  if (n >= 15) {
    const recent = bars.slice(-3).map(rng), before = bars.slice(-15, -3).map(rng);
    const r3 = recent.reduce((s, x) => s + x, 0) / 3, r12 = before.reduce((s, x) => s + x, 0) / 12;
    f.swingPct = +r12.toFixed(2);
    f.squeeze = r12 > 0 && r3 < r12 * 0.5; // range contracting: a move often follows (direction unknown)
    const v2 = bars.slice(-2).reduce((s, x) => s + (x.v || 0), 0) / 2, v12 = bars.slice(-14, -2).reduce((s, x) => s + (x.v || 0), 0) / 12;
    f.volAccel = v12 > 0 && v2 > v12 * 2 && bars[n - 1].c >= bars[n - 2].c; // volume doubling while not falling
  } else if (last.length) f.swingPct = +(last.reduce((s, x) => s + rng(x), 0) / last.length).toFixed(2);
  if (support != null && price != null && n >= 3) {
    const low3 = Math.min(...bars.slice(-3).map(x => x.l));
    f.supportRecovery = low3 <= support * 1.003 && price >= support * (1 + Math.max(0.5, (f.swingPct || 2) / 2) / 100); // tagged support, now back above
  }
  const s1 = info?.stats1h, s6 = info?.stats6h;
  if (s1) {
    const bv = +s1.buyVolume || 0, sv = +s1.sellVolume || 0, buyShare = bv + sv > 0 ? bv / (bv + sv) : null;
    f.buyShare1h = buyShare == null ? null : +buyShare.toFixed(3);
    const nb1 = +s1.numBuys || 0, nb6 = +(s6?.numBuys) || 0;
    f.buyersUp = buyShare != null && buyShare >= 0.55 && (+s1.numNetBuyers || 0) > 0 && nb6 > 0 && nb1 > nb6 / 6 * 1.5; // buys/hour 1.5x the 6-h pace
    f.liqUp = (+s1.liquidityChange || 0) >= 3;
    if (s6) { const bv6 = +s6.buyVolume || 0, sv6 = +s6.sellVolume || 0, sh6 = bv6 + sv6 > 0 ? sv6 / (bv6 + sv6) : null;
      f.sellEasing = sh6 != null && buyShare != null && (1 - buyShare) < sh6 - 0.10; } // sell share this hour 10+ points under the 6-h share
    if (info.organicScore != null) f.organic = +(+info.organicScore).toFixed(1);
  }
  if (ch1h != null && mktCh1h != null) f.relStrength = +(ch1h - mktCh1h).toFixed(2);
  if (score != null && parkScore != null) f.scoreJump = score - parkScore;
  return f;
}

// sig = {score, supportPts, ch1h, ch24h, f: features(...)}. Returns {why, triggers: [...], cls} or null.
// cls: 'momentum' | 'structure' | 'participation' | 'recovery check'. Every trigger that fires is listed (for the wake record).
export function wakeWhy(s) {
  const tr = [], f = s.f || {};
  if (s.score != null && s.score >= P.wakeScore) tr.push(['score', `discovery score ${s.score}`, 'structure']);
  if (s.supportPts > 0 && s.score != null && s.score >= P.wakeSupportScore) tr.push(['support', `near support, score ${s.score}`, 'structure']);
  if (f.scoreJump != null && f.scoreJump >= P.wakeScoreJump) tr.push(['scoreJump', `discovery score up ${f.scoreJump} since parked`, 'structure']);
  if (f.higherLow) tr.push(['higherLow', 'three rising hourly lows', 'structure']);
  if (f.breakout) tr.push(['breakout', 'price above the last 7 hourly highs', 'momentum']);
  if (f.supportRecovery) tr.push(['supportRecovery', 'tagged support and recovered', 'structure']);
  if (f.squeeze && (f.buyersUp || f.volAccel || f.higherLow)) tr.push(['squeeze', 'hourly range squeezed with buyers or a higher low', 'structure']);
  if (f.volAccel) tr.push(['volAccel', 'volume doubling while not falling', 'participation']);
  if (f.buyersUp) tr.push(['buyersUp', `buyers picking up (buy share ${Math.round((f.buyShare1h || 0) * 100)}%)`, 'participation']);
  if (f.liqUp && (f.buyersUp || (s.ch1h ?? 0) >= 0)) tr.push(['liqUp', 'liquidity growing', 'participation']);
  if (f.relStrength != null && f.relStrength >= P.wakeRelStrength && (s.ch1h ?? 0) > 0) tr.push(['relStrength', `${f.relStrength.toFixed(1)} points stronger than the market this hour`, 'momentum']);
  if (s.ch1h != null && s.ch1h >= P.wakeMomentum) tr.push(['momentum1h', `up ${s.ch1h.toFixed(1)}% vs the hourly close ~1 h ago`, 'momentum']);
  if (s.ch24h != null && s.ch24h >= P.wakeDay) tr.push(['strength24h', `up ${s.ch24h.toFixed(1)}% vs ~24 h ago`, 'momentum']);
  // a big drop alone never wakes; with a higher low or easing selling it is worth a recovery check (rules decide, unchanged)
  if (s.ch24h != null && s.ch24h <= -P.wakeDay && (f.higherLow || f.sellEasing)) tr.push(['recovery', `down ${(-s.ch24h).toFixed(1)}% today but ${f.higherLow ? 'making higher lows' : 'selling is easing'}`, 'recovery check']);
  if (!tr.length) return null;
  const order = ['structure', 'participation', 'momentum', 'recovery check'];
  const cls = order.find(c => tr.some(x => x[2] === c));
  return {why: tr.map(x => x[1]).join('; '), triggers: tr.map(x => x[0]), cls};
}

// Confidence direction from a short history [[t, conf], ...]: points gained over the last ~5 min (null = not enough data).
export function confTrend(hist, t) {
  const h = (hist || []).filter(x => t - x[0] <= 6 * M && x[1] != null); if (h.length < 3) return null;
  return h[h.length - 1][1] - h[0][1];
}

// hunt: running rotating bots [{key, holding, buying, pending, reserved, owned, conf, confHist, lowSince, startedAt, probeUntil, sig}]
// parked: {key: {since, mint, symbol, sig, parkScore, promotedAt}}
export function decide({hunt, parked, t, level = 0, lastProbeAt = 0, freeSlots = Infinity, probeIdx = 0, rand = Math.random}) {
  const park = [], wake = [];
  // parked coins that want a thread
  const ws = Object.entries(parked).map(([key, p]) => ({key, ...p, w: wakeWhy(p.sig || {})})).filter(x => x.w)
    .sort((a, b) => (b.sig?.score ?? 0) - (a.sig?.score ?? 0));
  const slots = level < 2 ? Math.min(P.maxWakesPerCheck, freeSlots) : 0;
  const waiting = Math.max(0, ws.length - slots); // stronger candidates that cannot get a slot right now
  let early = 0;
  const cands = [];
  for (const h of hunt) {
    if (h.holding || h.buying || h.pending || h.reserved || h.owned === false || h.probeUntil > t) continue; // money in motion or not ours
    const ran = t - (h.startedAt || t);
    if (h.conf == null || h.conf >= P.parkConf || !h.lowSince) continue;
    const tr = confTrend(h.confHist, t);
    if (tr != null && tr >= P.risingPts) continue; // developing: keep the thread
    if (wakeWhy(h.sig || {})) continue;            // it shows a setup sign: keep the thread
    const lowFor = t - h.lowSince;
    const normal = ran >= P.minRunMin * M && lowFor >= (level >= 1 ? 5 : P.parkAfterMin) * M;
    const fast = !normal && waiting > early && ran >= P.fastParkMinRun * M && lowFor >= P.fastParkMinRun * M && h.conf < P.fastParkConf && (tr == null || tr <= 0);
    if (!normal && !fast) continue;
    if (fast) early++;
    cands.push({key: h.key, conf: h.conf, why: fast
      ? `buy confidence ${h.conf}, not rising, and a stronger parked coin is waiting for a slot (early park after ${Math.round(ran / M)} min)`
      : `buy confidence ${h.conf} (under ${P.parkConf} for ${Math.round(lowFor / M)} min), not rising, no setup sign`, fast});
  }
  park.push(...cands);
  if (level < 2) {
    const room = Math.min(P.maxWakesPerCheck, freeSlots + early); // early parks free their slots
    for (const x of ws.slice(0, room)) wake.push({key: x.key, why: x.w.why, triggers: x.w.triggers, cls: x.w.cls});
    const left = room - wake.length;
    if (left > 0 && t - lastProbeAt >= P.probeEveryMin * M) {
      const pool = Object.entries(parked).filter(([k]) => !wake.some(w => w.key === k)).map(([key, p]) => ({key, ...p}));
      const pk = probePick(pool, t, probeIdx, rand);
      if (pk) wake.push({key: pk.key, why: `recall probe (${pk.method}): no wake signal; checks whether the pool would miss a buy`, probe: true, method: pk.method, prob: pk.prob, cat: pk.cat, n: pk.n, nextIdx: pk.nextIdx});
    }
  }
  return {park, wake};
}

// ---------- stratified recall probes ----------
export const PROBE_CATS = ['nearly', 'improving', 'weak', 'new', 'noData', 'volatile', 'random'];
const inCat = (p, cat, t) => {
  const s = p.sig || {}, f = s.f || {};
  switch (cat) {
    case 'nearly': return s.score != null && s.score >= 40;                                   // just under the wake bar
    case 'improving': return s.score != null && p.parkScore != null && s.score - p.parkScore >= 5;
    case 'weak': return s.score != null && s.score < 25;                                       // previously weak
    case 'new': return p.promotedAt && t - p.promotedAt < 6 * 3.6e6;                           // promoted in the last 6 h
    case 'noData': return s.score == null;                                                     // missing price or chart lines
    case 'volatile': return (f.swingPct ?? 0) >= 6;                                            // hourly range 6%+
    case 'random': return true;
  }
  return false;
};
// Round robin over the 7 categories starting at probeIdx; an empty category is skipped. Inside a category the coin is picked
// uniformly at random, so its selection probability is 1/n (recorded). 'random' is the unbiased comparison sample.
export function probePick(parked, t, probeIdx = 0, rand = Math.random) {
  if (!parked.length) return null;
  for (let i = 0; i < PROBE_CATS.length; i++) {
    const ci = (probeIdx + i) % PROBE_CATS.length, cat = PROBE_CATS[ci], xs = parked.filter(p => inCat(p, cat, t));
    if (!xs.length) continue;
    const k = Math.min(xs.length - 1, Math.floor(rand() * xs.length));
    return {key: xs[k].key, cat, n: xs.length, prob: +(1 / xs.length).toFixed(4), method: `${cat}: 1 of ${xs.length} picked at random`, nextIdx: ci + 1};
  }
  return null;
}

// ---------- measurement ----------
// A normal wake that reached 70+ = true positive, else false positive. A probe that reached 70+ = false negative (the wake
// rules missed it), else true negative. Only 'random' probes estimate the miss rate of the whole parked population; targeted
// probes are diagnostics. This is SAMPLED recall over parked coins, not market-wide recall.
export function recall(probes, wakes = []) {
  const dp = probes.filter(p => p.done), dw = wakes.filter(w => w.done);
  const TP = dw.filter(w => (w.maxConf ?? 0) >= 70).length, FP = dw.length - TP;
  const FN = dp.filter(p => (p.maxConf ?? 0) >= 70).length, TN = dp.length - FN;
  const rnd = dp.filter(p => p.cat === 'random'), rMiss = rnd.filter(p => (p.maxConf ?? 0) >= 70).length;
  const byCat = {}; for (const p of dp) { const c = byCat[p.cat || 'oldest (v1)'] ||= {probes: 0, missed: 0}; c.probes++; if ((p.maxConf ?? 0) >= 70) c.missed++; }
  const byTrigger = {}; for (const w of dw) for (const k of w.triggers || ['v1']) { const c = byTrigger[k] ||= {wakes: 0, reached70: 0, bought: 0}; c.wakes++; if ((w.maxConf ?? 0) >= 70) c.reached70++; if (w.bought) c.bought++; }
  return {probes: dp.length, missed: FN, bestConf: dp.reduce((a, p) => Math.max(a, p.maxConf ?? 0), 0),
    TP, FP, FN, TN, precision: dw.length ? +(TP / dw.length).toFixed(3) : null,
    randomProbes: rnd.length, randomMissRate: rnd.length ? +(rMiss / rnd.length).toFixed(3) : null, randomMissCI95: wilson(rMiss, rnd.length),
    byCat, byTrigger,
    latency: quant(dw.map(w => w.readyAt != null && w.detectedAt != null ? w.readyAt - w.detectedAt : null).filter(x => x != null)),
    note: 'TP/FP from normal wakes, FN/TN from recall probes. Only random probes estimate the parked miss rate; this is sampled recall over parked coins, not market-wide recall.'};
}
export function wilson(k, n, z = 1.96) {
  if (!n) return null; const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [+((c - m) / d).toFixed(3), +((c + m) / d).toFixed(3)];
}
const quant = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), q = p => s[Math.min(s.length - 1, Math.floor(p * s.length))]; return {n: s.length, p50Ms: q(0.5), p90Ms: q(0.9), maxMs: s[s.length - 1]}; };
