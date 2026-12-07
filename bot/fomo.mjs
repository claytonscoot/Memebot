// FOMO picks (owner Dec 6 9:30 PM CT): a separate WATCH + PAPER list of the hottest coins, the kind that run +100% fast.
// PAPER ONLY: nothing here buys or sells, and no live rule reads it. It ranks the screener's coins on a FOMO score,
// opens a pretend $10 trade when a top pick is still rising, and records exactly what would have happened, so a real
// "risky bot" plan can be judged on evidence later (owner approval needed for any real money).
export const FOMO_VERSION = 'fomo-paper-v1';
export const FP = {
  minLiq: 20000, minHolders: 300, maxTop10: 50, // floor safety (lower than the live rules on purpose; still no mint/freeze/copycat/bot-trading)
  top: 5, entryScore: 60, entryCh5m: 3,          // paper entry: a top-5 pick scoring 60+ still up 3%+ in the last 5 min
  size: 10, cost: 3,                              // pretend $10, 3% round-trip cost taken off every result
  // exits = our live momentum rules (owner 9:31 PM CT "use our current rules for them"): stop −18% (the momentum cap; no 15-min
  // low here), break-even +1.5% once +10%, keep 40% of the peak gain once +15% (momkeep), 20% trail once +20%. No time exit.
  stop: 18, beAt: 10, be: 1.5, keepAt: 15, keepFrac: 0.4, trailFrom: 20, trail: 20,
  reentryMin: 60,
};
const BAD = /Mint still on|Freeze still on|Copycat|Mostly bot trading/;
const clamp01 = x => Math.max(0, Math.min(1, x));

// 0-100. Momentum 50 (5-min 25, 1-hour 25), turnover 15, liquidity 10, holders 10, fresh coin 15. Missing data scores 0.
export function fomoScore(c) {
  if (!c || !c.mint) return null;
  if ((c.safeFails || []).some(f => BAD.test(f))) return null;
  if (!((c.liq ?? 0) >= FP.minLiq) || !((c.holders ?? 0) >= FP.minHolders) || (c.top10Pct ?? 100) > FP.maxTop10) return null;
  if (!((c.ch5m ?? 0) > 0)) return null; // must still be rising
  const parts = {
    m5: Math.round(25 * clamp01((c.ch5m ?? 0) / 15)),
    h1: Math.round(25 * clamp01((c.ch1h ?? 0) / 50)),
    turnover: Math.round(15 * clamp01(((c.vol24h ?? 0) / Math.max(1, c.mcap ?? 0)) / 3)),
    liq: Math.round(10 * clamp01((c.liq ?? 0) / 100000)),
    holders: Math.round(10 * clamp01((c.holders ?? 0) / 2000)),
    fresh: c.ageHours != null && c.ageHours <= 48 ? 15 : c.ageHours != null && c.ageHours <= 168 ? 7 : 0,
  };
  return {score: Object.values(parts).reduce((a, b) => a + b, 0), parts};
}

// What our live rules would say (display only): the real bots never buy these unless all are clear.
export function liveBlocks(c) {
  const b = [];
  if (!((c.mcap ?? 0) >= 1e6)) b.push('under $1M market cap');
  if (c.ageHours != null && c.ageHours < 24) b.push('under 1 day old');
  if (!((c.liq ?? 0) >= 40000)) b.push('liquidity under $40K');
  for (const f of c.safeFails || []) if (!/Under 3 days old/.test(f)) b.push(f.toLowerCase());
  return [...new Set(b)];
}
export function rankFomo(coins) {
  return (coins || []).map(c => ({c, s: fomoScore(c)})).filter(x => x.s).sort((a, b) => b.s.score - a.s.score).slice(0, FP.top)
    .map(({c, s}) => ({mint: c.mint, symbol: c.symbol, score: s.score, parts: s.parts, mcap: c.mcap ?? null, liq: c.liq ?? null, holders: c.holders ?? null,
      top10Pct: c.top10Pct ?? null, ageHours: c.ageHours ?? null, ch5m: c.ch5m ?? null, ch1h: c.ch1h ?? null, ch24h: c.ch24h ?? null, vol24h: c.vol24h ?? null, warnings: c.safeFails || [], liveBlocks: liveBlocks(c)}));
}

// One paper step. st = {open: {mint: trade}, closed: [], last: {mint: closedAt}}; picks = rankFomo(); px = {mint: usdPrice}.
export function fomoStep(st, picks, px, t = Date.now()) {
  st.open ||= {}; st.closed ||= []; st.last ||= {};
  for (const [m, p] of Object.entries(st.open)) {
    const price = px[m]; if (!(price > 0)) { if (t - (p.seenAt || p.at) > 10 * 60e3) close(p, p.lastPx || p.entry, 'no price for 10 min (counted at the last price)'); continue; }
    p.lastPx = price; p.seenAt = t; p.peak = Math.max(p.peak, price); p.low = Math.min(p.low, price);
    const g = (price / p.entry - 1) * 100, pk = (p.peak / p.entry - 1) * 100, fromPeak = (1 - price / p.peak) * 100, min = (t - p.at) / 60e3;
    if (p.at10 == null && min >= 10) p.at10 = +g.toFixed(1);
    let floor = p.entry * (1 - FP.stop / 100), lbl = `stop −${FP.stop}%`;
    const up = (x, l) => { if (x > floor) { floor = x; lbl = l; } };
    if (pk >= FP.beAt) up(p.entry * (1 + FP.be / 100), 'break-even (+1.5%) after +10%');
    if (pk >= FP.keepAt) up(p.entry * (1 + FP.keepFrac * pk / 100), `profit lock (keeps 40% of the +${pk.toFixed(0)}% peak)`);
    if (pk >= FP.trailFrom) up(p.peak * (1 - FP.trail / 100), `20% trail from the +${pk.toFixed(0)}% peak`);
    if (price <= floor) close(p, price, lbl);
  }
  function close(p, price, why) {
    const pct = (price / p.entry - 1) * 100 - FP.cost;
    st.closed.unshift({...p, exit: price, exitAt: t, why, pct: +pct.toFixed(1), usd: +(FP.size * pct / 100).toFixed(2), mfe: +((p.peak / p.entry - 1) * 100).toFixed(1), mae: +((p.low / p.entry - 1) * 100).toFixed(1), heldMin: Math.round((t - p.at) / 60e3)});
    st.closed = st.closed.slice(0, 200); st.last[p.mint] = t; delete st.open[p.mint];
  }
  for (const k of picks) {
    if (st.open[k.mint] || (st.last[k.mint] && t - st.last[k.mint] < FP.reentryMin * 60e3)) continue;
    const price = px[k.mint];
    if (price > 0 && k.score >= FP.entryScore && (k.ch5m ?? 0) >= FP.entryCh5m)
      st.open[k.mint] = {mint: k.mint, symbol: k.symbol, at: t, entry: price, peak: price, low: price, score: k.score, mcap: k.mcap, ch5m: k.ch5m, ch1h: k.ch1h, liq: k.liq, ageHours: k.ageHours};
  }
  const c = st.closed, w = c.filter(x => x.pct > 0);
  st.summary = {n: c.length, wins: w.length, usd: +c.reduce((a, x) => a + x.usd, 0).toFixed(2), avgPct: c.length ? +(c.reduce((a, x) => a + x.pct, 0) / c.length).toFixed(1) : null,
    hit100: c.filter(x => x.mfe >= 100).length, stopped: c.filter(x => /^stop/.test(x.why)).length, avgAt10: c.filter(x => x.at10 != null).length ? +(c.filter(x => x.at10 != null).reduce((a, x) => a + x.at10, 0) / c.filter(x => x.at10 != null).length).toFixed(1) : null};
  return st;
}
