// FOMO picks (owner Dec 6 9:30 PM CT): a separate WATCH + PAPER list of the hottest coins, the kind that run +100% fast.
// PAPER ONLY: nothing here buys or sells, and no live rule reads it. It ranks the screener's coins on a FOMO score,
// opens a pretend $10 trade when a top pick is still rising, and records exactly what would have happened, so a real
// "risky bot" plan can be judged on evidence later (owner approval needed for any real money).
export const FOMO_VERSION = 'fomo-paper-v2.6';
export const FP = {
  minLiq: 20000, minHolders: 300, maxTop10: 50, // floor safety (lower than the live rules on purpose; still no mint/freeze/copycat/bot-trading)
  top: 5, entryScore: 60, entryCh5m: 3,          // paper entry: a top-5 pick scoring 60+ still up 3%+ in the last 5 min
  size: 10, cost: 3,                              // pretend $10, 3% round-trip cost taken off every result
  // exits = our live momentum rules (owner 9:31 PM CT "use our current rules for them"): stop −18% (the momentum cap; no 15-min
  // low here), break-even +1.5% once +10%, keep 40% of the peak gain once +15% (momkeep), 20% trail once +20%. No time exit.
  stop: 18, beAt: 10, be: 1.5, keepAt: 15, keepFrac: 0.4, trailFrom: 20, trail: 20,
  reentryMin: 60,
};
// v2 (owner Dec 6 10:13 PM CT: "tons of these coins ... new rules for Fomo buying only"): own wider search (Jupiter hot
// lists, hundreds of coins, minus coins our bots already watch/hold) and its own looser PAPER rules. No $1M minimum, no
// 1-day age rule, no confidence. Hard safety only. Still paper only.
export const FP2 = {
  minLiq: 10000, minMc: 30000, maxMc: 20e6, minHolders: 100, maxTop10: 50,
  ch5m: 5, minVol5m: 5000, buyRatio: 1.2, top: 5, maxOpen: 5,
  minCh1h: 0, minScore: 50, // v2.2 (Dec 7 paper evidence): 1h-down coins and score <50 entries lost $11.9 of $15.1 in losses
  size: 10, cost: 3, reentryMin: 30, entryScore: 0, entryCh5m: 5,
  stop: 18, beAt: 15, be: 1.5, keepAt: Infinity, keepFrac: 0, halfAt: 100, trailFrom: 30, trail: 25,
  scaleFirst: 3, scaleAdd: 7, // v2.5 (owner Dec 7 5:46 PM CT): buys $3 first, adds $7 only if up at 10 min. Replaced the flat $10 version.
  noRebuyAfterLoss: true, sellIfDownAt10: true, // v2.3: sell if below the buy price at the 10-minute mark
};
// v2.2 shadow B (Dec 7, owner "how can we tweak to make more profit"): same picks and prices, but once a trade has been up
// 15% it keeps HALF of its best gain (break-even line moves up with the peak). Paper record only, side by side with A.
export const FP2B = {...FP2, keepAt: 15, keepFrac: 0.5};
// v2.4 version C (owner Dec 7 5:44 PM CT idea): same picks and exits as A, but buys $3 first and adds $7 only if up at 10 minutes.
export const FP2C = FP2; // version C became the main version (v2.5)
export const FOMO2_LISTS = ['toptrending/5m', 'toporganicscore/5m', 'toptraded/5m', 'toptrending/1h', 'recent', // v2.6 (owner Dec 7 6:50 PM CT "not looking at all the coins"): 6 more Jupiter lists
  'toptraded/1h', 'toporganicscore/1h', 'toptrending/6h', 'toptraded/6h', 'toporganicscore/6h', 'toptrending/24h'];
const nn = x => (x == null || x === '' || isNaN(+x)) ? null : +x;
const r1 = x => nn(x) == null ? null : +nn(x).toFixed(1);
// One Jupiter tokens/v2 row -> FOMO v2 candidate with the reasons it is blocked (empty = passes).
export function fomo2Check(t, ours = new Set(), now = Date.now()) {
  const s5 = t.stats5m || {}, a = t.audit || {};
  const created = Date.parse(t.firstPool?.createdAt || t.createdAt || '') || null;
  const c = {mint: t.id, symbol: t.symbol, mcap: nn(t.mcap ?? t.fdv), liq: nn(t.liquidity), holders: nn(t.holderCount), top10Pct: nn(a.topHoldersPercentage),
    ch5m: r1(s5.priceChange), ch1h: r1(t.stats1h?.priceChange), ch24h: r1(t.stats24h?.priceChange), buyVol: nn(s5.buyVolume) || 0, sellVol: nn(s5.sellVolume) || 0,
    organic: t.organicScoreLabel || null, ageHours: created ? +((now - created) / 3.6e6).toFixed(1) : null, px: nn(t.usdPrice)};
  c.vol5m = c.buyVol + c.sellVol;
  const b = [];
  if (ours.has(c.mint)) b.push('already ours');
  if (a.mintAuthorityDisabled !== true) b.push('mint not off');
  if (a.freezeAuthorityDisabled !== true) b.push('freeze not off');
  if (a.isSus) b.push('flagged suspicious');
  if (!((c.liq ?? 0) >= FP2.minLiq)) b.push('liquidity under $10K');
  if (!((c.mcap ?? 0) >= FP2.minMc)) b.push('MC under $30K'); else if (c.mcap > FP2.maxMc) b.push('MC over $20M');
  if (!((c.holders ?? 0) >= FP2.minHolders)) b.push('under 100 holders');
  if (c.top10Pct != null && c.top10Pct > FP2.maxTop10) b.push('top holders over 50%');
  if (!((c.ch5m ?? 0) >= FP2.ch5m)) b.push('not up 5% in 5 min');
  if (!(c.vol5m >= FP2.minVol5m)) b.push('under $5K traded in 5 min');
  if (!(c.buyVol >= FP2.buyRatio * Math.max(1, c.sellVol))) b.push('buyers not ahead');
  if (!((c.ch1h ?? -1) >= FP2.minCh1h)) b.push('down on the hour');
  c.blocks = b;
  c.score = Math.round(40 * clamp01((c.ch5m || 0) / 30) + 30 * clamp01((c.buyVol / Math.max(1, c.sellVol) - 1) / 2) + 30 * clamp01(c.vol5m / Math.max(1, c.liq || 1)));
  if (c.score < FP2.minScore) b.push('FOMO score under 50');
  c.liveBlocks = liveBlocks({mcap: c.mcap, ageHours: c.ageHours, liq: c.liq, safeFails: []});
  return c;
}
// tokens = Jupiter rows from the hot lists (any order, duplicates ok). Returns {picks (top 5 passing), scanned, blocks}.
export function rankFomo2(tokens, ours = new Set(), now = Date.now()) {
  const seen = new Map(); for (const t of tokens || []) if (t?.id && !seen.has(t.id)) seen.set(t.id, t);
  const cs = [...seen.values()].map(t => fomo2Check(t, ours, now)), blocks = {};
  // copycat (v2.1): another coin in the scan with the same ticker and more liquidity -> this one is blocked
  const best = {}; for (const c of cs) { const k = String(c.symbol || '').toUpperCase(); if (!best[k] || (c.liq || 0) > (best[k].liq || 0)) best[k] = c; }
  for (const c of cs) if (best[String(c.symbol || '').toUpperCase()] !== c) c.blocks.push('copycat (same ticker, bigger coin)');
  for (const c of cs) for (const b of c.blocks) blocks[b] = (blocks[b] || 0) + 1;
  const picks = cs.filter(c => !c.blocks.length).sort((a, b) => b.score - a.score).slice(0, FP2.top);
  return {picks, scanned: cs.length, passed: cs.filter(c => !c.blocks.length).length, blocks};
}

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
export function fomoStep(st, picks, px, t = Date.now(), R = FP) {
  st.open ||= {}; st.closed ||= []; st.last ||= {};
  // v2.4 (owner Dec 7 5:42 PM CT): a coin that lost once is never bought again on FOMO paper (backfilled from old losses).
  if (R.noRebuyAfterLoss && !st.lost) { st.lost = {}; for (const c of st.closed) if (c.usd < 0 && c.mint) st.lost[c.mint] ||= c.exitAt || t; }
  for (const [m, p] of Object.entries(st.open)) {
    const price = px[m]; if (!(price > 0)) { if (t - (p.seenAt || p.at) > 10 * 60e3) close(p, R === FP ? (p.lastPx || p.entry) : 0, R === FP ? 'no price for 10 min (counted at the last price)' : 'price vanished for 10 min (counted as a total loss)'); continue; }
    p.lastPx = price; p.seenAt = t; p.peak = Math.max(p.peak, price); p.low = Math.min(p.low, price);
    const g = (price / p.entry - 1) * 100, pk = (p.peak / p.entry - 1) * 100, fromPeak = (1 - price / p.peak) * 100, min = (t - p.at) / 60e3;
    if (p.at10 == null && min >= 10) { p.at10 = +g.toFixed(1);
      // version C (owner Dec 7 5:44 PM CT): start small, add the rest only if the coin is up at the 10-minute check
      if (R.scaleAdd && g > 0 && p.tr) p.tr.push({px: price, usd: R.scaleAdd, at: t});
      // v2.3 (owner Dec 7 10:01 AM CT "Yes"): FOMO is a quick scalp. Not up at the 10-minute mark = sell.
      if (R.sellIfDownAt10 && g < 0) { close(p, price, 'not up at 10 min (quick-scalp exit)'); continue; } }
    if (R.halfAt && !p.half && g >= R.halfAt) { p.half = true; p.halfPct = +g.toFixed(1); p.halfPx = price; }
    let floor = p.entry * (1 - R.stop / 100), lbl = `stop −${R.stop}%`;
    const up = (x, l) => { if (x > floor) { floor = x; lbl = l; } };
    if (pk >= R.beAt) up(p.entry * (1 + R.be / 100), `break-even (+${R.be}%) after +${R.beAt}%`);
    if (pk >= R.keepAt) up(p.entry * (1 + R.keepFrac * pk / 100), `profit lock (keeps ${Math.round(R.keepFrac * 100)}% of the +${pk.toFixed(0)}% peak)`);
    if (pk >= R.trailFrom) up(p.peak * (1 - R.trail / 100), `${R.trail}% trail from the +${pk.toFixed(0)}% peak`);
    if (price <= floor) close(p, price, lbl);
  }
  function close(p, price, why) {
    const g = (price / p.entry - 1) * 100; let pct = (p.half ? (p.halfPct + g) / 2 : g) - R.cost, usd = R.size * pct / 100;
    if (p.tr) { const sz = p.tr.reduce((a, x) => a + x.usd, 0); usd = p.tr.reduce((a, x) => a + x.usd * ((p.half && p.halfPx ? ((p.halfPx / x.px - 1) + (price / x.px - 1)) / 2 : price / x.px - 1) * 100 - R.cost) / 100, 0); pct = usd / sz * 100; }
    st.closed.unshift({...p, exit: price, exitAt: t, why, pct: +pct.toFixed(1), usd: +usd.toFixed(2), sizeUsd: p.tr ? p.tr.reduce((a, x) => a + x.usd, 0) : R.size, mfe: +((p.peak / p.entry - 1) * 100).toFixed(1), mae: +((p.low / p.entry - 1) * 100).toFixed(1), heldMin: Math.round((t - p.at) / 60e3)});
    st.closed = st.closed.slice(0, 200); st.last[p.mint] = t; delete st.open[p.mint];
    if (R.noRebuyAfterLoss && st.closed[0].usd < 0) (st.lost ||= {})[p.mint] = t;
  }
  for (const k of picks) {
    if (R.maxOpen && Object.keys(st.open).length >= R.maxOpen) break;
    if (R.noRebuyAfterLoss && st.lost?.[k.mint]) continue;
    if (st.open[k.mint] || (st.last[k.mint] && t - st.last[k.mint] < R.reentryMin * 60e3)) continue;
    const price = px[k.mint];
    if (R.halfAt && k.px > 0 && price < k.px * 0.97) continue; // v2: already fading since the list was read
    if (price > 0 && k.score >= R.entryScore && (k.ch5m ?? 0) >= R.entryCh5m)
      st.open[k.mint] = {mint: k.mint, symbol: k.symbol, at: t, entry: price, peak: price, low: price, score: k.score, mcap: k.mcap, ch5m: k.ch5m, ch1h: k.ch1h, liq: k.liq, ageHours: k.ageHours, holders: k.holders ?? null, organic: k.organic ?? null};
    if (R.scaleFirst) st.open[k.mint].tr = [{px: price, usd: R.scaleFirst, at: t}];
  }
  { const s = st.closed.filter(x => x.tr); st.scaleSummary = {n: s.length, wins: s.filter(x => x.usd > 0).length, usd: +s.reduce((a, x) => a + x.usd, 0).toFixed(2), sizeUsd: +s.reduce((a, x) => a + (x.sizeUsd || 0), 0).toFixed(2)}; }
  const c = st.closed, w = c.filter(x => x.pct > 0);
  st.summary = {n: c.length, wins: w.length, usd: +c.reduce((a, x) => a + x.usd, 0).toFixed(2), avgPct: c.length ? +(c.reduce((a, x) => a + x.pct, 0) / c.length).toFixed(1) : null,
    hit100: c.filter(x => x.mfe >= 100).length, stopped: c.filter(x => /^stop/.test(x.why)).length, avgAt10: c.filter(x => x.at10 != null).length ? +(c.filter(x => x.at10 != null).reduce((a, x) => a + x.at10, 0) / c.filter(x => x.at10 != null).length).toFixed(1) : null};
  return st;
}
