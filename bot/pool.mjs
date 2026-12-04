// Shared idle-watch pool v1 (MB-50 follow-up, ChatGPT 11:09 PM #9-16). Pure logic; bot/server.mjs applies it.
//
// A rotating (bounce) coin stays on the hunt list, but its full bot thread is PARKED while it is clearly nowhere near a buy.
// While parked, the server keeps watching it centrally (shared price, candles, discovery score: no thread). It WAKES
// (thread started again, same state file, so all learning is kept) on any sign of a setup, not only "near support".
// The pool never buys and never decides a buy: every buy still goes through the bot thread's full rules.
// Bots holding a trade, buying, or with an unresolved transaction are never parked. Owner and screener bots are not
// parked in v1.
// A recall probe wakes one parked coin every `probeEveryMin` even with no signal, and records the best buy confidence its
// thread reaches: if it reaches 70+, the pool's wake rules missed it (a false negative), which is how recall is measured.
export const POOL_VERSION = 'pool-v1';
export const P = {
  parkConf: 50,        // real buy confidence under this ...
  parkAfterMin: 10,    // ... continuously for this long (5 at memory level 1+) ...
  minRunMin: 10,       // ... and the thread has run at least this long (it needs time to compute)
  wakeScore: 50,       // wake: discovery score at/above this
  wakeSupportScore: 40,// wake: within reach of a support line (support part > 0) and score at/above this
  wakeMomentum: 3,     // wake: up 3%+ this hour (breakouts and momentum, which are not near support)
  wakeDay: 8,          // wake: up 8%+ on the day (relative strength)
  maxWakesPerCheck: 3,
  probeEveryMin: 30,
  probeRunMin: 10,
};
const M = 60e3;

// hunt: running rotating bots [{key, holding, buying, pending, conf, lowSince, startedAt}]
// parked: {key: {since, mint, symbol, sig: {score, supportPts, ch1h, ch24h}}}
export function decide({hunt, parked, t, level = 0, lastProbeAt = 0, freeSlots = Infinity}) {
  const park = [], wake = [];
  const after = (level >= 1 ? 5 : P.parkAfterMin) * M;
  for (const h of hunt) {
    if (h.holding || h.buying || h.pending || h.probeUntil > t) continue;
    if (t - (h.startedAt || t) < P.minRunMin * M) continue;
    if (h.conf == null || h.conf >= P.parkConf || !h.lowSince || t - h.lowSince < after) continue;
    const w = wakeWhy(h.sig || {}); if (w) continue; // it shows a setup sign: keep the thread
    park.push({key: h.key, why: `buy confidence ${h.conf} (under ${P.parkConf} for ${Math.round((t - h.lowSince) / M)} min) and no setup sign`});
  }
  if (level < 2) {
    const ws = Object.entries(parked).map(([key, p]) => ({key, ...p, why: wakeWhy(p.sig || {})})).filter(x => x.why)
      .sort((a, b) => (b.sig?.score ?? 0) - (a.sig?.score ?? 0));
    for (const x of ws.slice(0, Math.min(P.maxWakesPerCheck, freeSlots))) wake.push({key: x.key, why: x.why});
    const left = Math.min(P.maxWakesPerCheck, freeSlots) - wake.length;
    if (left > 0 && t - lastProbeAt >= P.probeEveryMin * M) {
      const cand = Object.entries(parked).filter(([k]) => !wake.some(w => w.key === k)).sort((a, b) => a[1].since - b[1].since)[0];
      if (cand) wake.push({key: cand[0], why: 'recall probe (no wake signal): checks whether the pool would miss a buy', probe: true});
    }
  }
  return {park, wake};
}
export function wakeWhy(s) {
  if (s.score != null && s.score >= P.wakeScore) return `discovery score ${s.score}`;
  if (s.supportPts > 0 && s.score != null && s.score >= P.wakeSupportScore) return `near support, score ${s.score}`;
  if (s.ch1h != null && s.ch1h >= P.wakeMomentum) return `momentum: up ${s.ch1h.toFixed(1)}% this hour`;
  if (s.ch24h != null && s.ch24h >= P.wakeDay) return `strength: up ${s.ch24h.toFixed(1)}% today`;
  return null;
}
// Recall bookkeeping: a probe that reached 70+ is a miss of the wake rules.
export function recall(probes) {
  const done = probes.filter(p => p.done);
  return {probes: done.length, missed: done.filter(p => (p.maxConf ?? 0) >= 70).length, bestConf: done.reduce((a, p) => Math.max(a, p.maxConf ?? 0), 0)};
}
