// Discovery funnel and ticker rotation (owner direction, Dec 3 9:17 PM CT). Pure functions, no network, no wallet:
// the server feeds them data it already has (screener list, shared prices, shared candles, bot state files).
//
// Levels
//   L1 broad      every coin the screener's Jupiter lists returned (thousands; centralized, no bot per coin)
//   L2 qualified  passes EVERY safety check (screener `safe`, or the rug-checked bounce list) - never loosened to fill a quota
//   L3 detailed   qualified AND has chart lines + a fresh price, so it gets a discovery score
//   L4 hunt       has a running bot (live buy confidence); this is what the ticker shows
//   L5 funded     holds a trade: always kept, never demoted, highest priority
//
// The DISCOVERY score ranks coins that have no bot yet. It is NOT buy confidence and never buys anything: a promoted
// coin's own bot still has to reach 70+ buy confidence through every normal rule. It is conservative by design:
// 100 needs every part ideal, and missing data scores 0 for that part (never a guess).
export const FUNNEL_VERSION = 'funnel-v1+rot-flat-v1';
export const P = {
  promoteMin: 45,        // rot-fast-v1 (owner Dec 7 8:12 PM CT "should change every minute"): was 55
  promoteMinOld: 55,        // discovery score a coin must hold to get a bot
  promoteChecks: 1,      // rot-fast-v1: was 2 (one minute check is enough)
  promoteChecksOld: 2,      // ... on this many minute checks in a row
  swapMargin: 10,        // rot-fast-v1: was 15
  swapMarginOld: 15,        // a full hunt list only swaps when the newcomer beats the weakest idle bot by 15+ points
  minStayMin: 30,        // a promoted bot keeps its slot at least 30 min (time to learn the coin)
  demoteBelow: 35,       // an idle bot whose discovery score stays under 35 ...
  demoteForMin: 30,      // ... for 30 min, and whose buy confidence is under 60, gives its slot back
  demoteConfMax: 60,
  reentryMin: 10,        // rot-fast-v1: was 30
  reentryMinOld: 30,        // a demoted coin needs 30 min (or a score of 75+) before it can be promoted again (rotation only, not trading)
  reentryScore: 75,
  reentryFloorMin: 10,   // Dec 4 churn fix: the 75+ override never applies within 10 min of a demotion ...
  reentryHiChecks: 3,    // ... and needs 75+ on 3 minute checks in a row (CATE came back 2 min after demotion, Slingoor 4 min, on one-check spikes)
  swapsPerMin: 3,
  flatSwing: 3,          // rot-flat-v1 (owner Dec 6): a coin whose normal hourly swing is under 3% can never pass the bots' swing check
};
if (process.env.ROT_FAST === "off") Object.assign(P, {promoteMin: P.promoteMinOld, promoteChecks: P.promoteChecksOld, swapMargin: P.swapMarginOld, reentryMin: P.reentryMinOld}); // rot-fast-v1 off switch (tests use it for the old numbers)

// Ticker bands (owner): PRIME 95+, STRONG 85-94, DEVELOPING 70-84, WEAK 50-69, POOR <50, gray when stale
export function band(conf, stale) {
  if (stale || conf == null || !Number.isFinite(conf)) return {band: 'STALE', color: 'gray'};
  if (conf >= 95) return {band: 'PRIME', color: 'brightgreen'};
  if (conf >= 85) return {band: 'STRONG', color: 'green'};
  if (conf >= 70) return {band: 'DEVELOPING', color: 'yellow'};
  if (conf >= 50) return {band: 'WEAK', color: 'orange'};
  return {band: 'POOR', color: 'red'};
}

const pct = (a, b) => (a / b - 1) * 100;
// Hourly rows {t,o,h,l,c}: normal hourly swing = median (high-low)/low over the last 48 bars
export function hourlySwing(h1) {
  const r = (h1 || []).slice(-48).filter(x => x.l > 0).map(x => (x.h - x.l) / x.l * 100).sort((a, b) => a - b);
  return r.length >= 12 ? r[Math.floor(r.length / 2)] : null;
}

// Discovery score 0-100 with a reason per part. levels = {sup, res} from levels.mjs levelsAt.
export function discoveryScore({price, levels, h1, ch1h, ch24h, liq}) {
  const parts = [], missing = [];
  const add = (k, pts, max, why) => parts.push({k, pts: Math.round(pts), max, why});
  const sw = hourlySwing(h1);
  if (!price) missing.push('price');
  if (!levels) missing.push('chart lines');
  if (sw == null) missing.push('hourly candles');
  // support location (35): within 1 hourly swing above support is best; below support (broken) scores 0
  if (price && levels?.sup && sw) {
    const off = pct(price, levels.sup.v), inSw = off / sw;
    const pts = off < 0 ? 0 : inSw <= 1 ? 35 : inSw <= 3 ? 35 - (inSw - 1) * 12.5 : 0;
    add('support', pts, 35, off < 0 ? `under support (${off.toFixed(1)}%)` : `${off.toFixed(1)}% above support (${inSw.toFixed(1)} swings)`);
  } else add('support', 0, 35, 'no support line or swing yet');
  // room to resistance (15): 3+ swings of room is full marks
  if (price && levels?.res && sw) {
    const room = pct(levels.res.v, price) / sw; add('room', Math.min(15, room * 5), 15, `${room.toFixed(1)} swings to resistance`);
  } else if (price && levels && !levels.res) add('room', 10, 15, 'no resistance line overhead');
  else add('room', 0, 15, 'no resistance data');
  // this hour (20): up but not chasing is best (same idea as the bots' "no chasing" rule)
  if (ch1h != null && sw) {
    const pts = ch1h > 1.5 * sw ? 5 : ch1h > 0 ? 20 : ch1h > -sw ? 10 : 0;
    add('hour', pts, 20, ch1h > 1.5 * sw ? `up ${ch1h.toFixed(1)}% this hour: chasing` : `${ch1h >= 0 ? 'up' : 'down'} ${Math.abs(ch1h).toFixed(1)}% this hour`);
  } else add('hour', 0, 20, 'no 1-hour change');
  // the day (15)
  if (ch24h != null) add('day', ch24h >= 0 ? 15 : ch24h >= -5 ? 10 : ch24h >= -15 ? 4 : 0, 15, `${ch24h >= 0 ? 'up' : 'down'} ${Math.abs(ch24h).toFixed(1)}% today`);
  else add('day', 0, 15, 'no 24-hour change');
  // tradability (15): the bots' swing rule (normal hourly swing 3%+, x1.5 no more than 10%) and liquidity depth
  if (sw != null) add('swing', sw >= 3 && sw * 1.5 <= 10 ? 10 : 0, 10, `normal hourly swing ${sw.toFixed(1)}%${sw < 3 ? ' (too calm)' : sw * 1.5 > 10 ? ' (too wild)' : ''}`);
  else add('swing', 0, 10, 'no swing yet');
  add('liquidity', liq >= 100000 ? 5 : 0, 5, liq ? `$${Math.round(liq / 1000)}K liquidity` : 'liquidity unknown');
  const score = parts.reduce((a, p) => a + p.pts, 0);
  return {score: Math.max(0, Math.min(100, score)), parts, missing, swing: sw, v: FUNNEL_VERSION};
}

// Rotation decision for one minute. Inputs:
//   cands: [{mint, symbol, score}]                      scored qualified coins with no bot (L3)
//   hunt:  [{mint, name, key, holding, buying, conf, startedAt, score, lowSince}]   running rotating bots
//   mem:   persistent memory {mint: {okChecks, lowSince, demotedAt}} (mutated)
//   slots: how many rotating bots may run
// Returns {promote: [cand], demote: [{bot, why}]}. Holding or buying bots are never demoted.
export function rotate({cands, hunt, mem, slots, t = Date.now()}) {
  const out = {promote: [], demote: []};
  for (const c of cands) { const m = mem[c.mint] ||= {}; m.okChecks = c.score >= P.promoteMin ? (m.okChecks || 0) + 1 : 0; m.hiChecks = c.score >= P.reentryScore ? (m.hiChecks || 0) + 1 : 0; m.lastScore = c.score; }
  for (const b of hunt) { const m = mem[b.mint] ||= {}; if (b.score != null && b.score < P.demoteBelow) m.lowSince ||= t; else m.lowSince = 0; m.lastScore = b.score; }
  const idle = b => !b.holding && !b.buying && !b.upBoth && t - (b.startedAt || 0) >= P.minStayMin * 60e3; // updh-v1: a coin up on the hour and the day is never swapped out
  // rot-flat-v1 (owner Dec 6 2:56 PM CT "do they need to be swapped out"): calm coins (normal hourly swing under 3%) scored
  // 80-100 on discovery and buy confidence but could never pass the swing check, and confidence 60/70+ protected them from
  // swaps, so ~10 of 30 slots sat on coins that can't be bought. Now: a calm coin is not promoted (unless it is a hot runner),
  // and a calm idle bot loses its confidence protection and is the first one swapped out.
  const flat = b => b.swing != null && b.swing < P.flatSwing;
  cands = cands.filter(c => c.hot || !flat(c));
  // 1. demote: stays weak for 30 min on discovery score AND buy confidence is under 60
  for (const b of hunt) {
    const m = mem[b.mint];
    if (idle(b) && m.lowSince && t - m.lowSince >= P.demoteForMin * 60e3 && !(b.conf >= P.demoteConfMax))
      out.demote.push({bot: b, why: `discovery score ${b.score} under ${P.demoteBelow} for ${Math.round((t - m.lowSince) / 6e4)} min, buy confidence ${b.conf ?? '?'}`});
  }
  let free = slots - hunt.length + out.demote.length;
  const ready = cands.filter(c => { const m = mem[c.mint]; return m.okChecks >= P.promoteChecks && (!m.demotedAt || t - m.demotedAt >= P.reentryMin * 60e3 || (t - m.demotedAt >= P.reentryFloorMin * 60e3 && c.score >= P.reentryScore && (m.hiChecks || 0) >= P.reentryHiChecks)); })
    .sort((a, b) => b.score - a.score);
  let swaps = 0;
  for (const c of ready) {
    if (free > 0) { out.promote.push({...c, why: `discovery score ${c.score} (held ${mem[c.mint].okChecks} checks)`}); free--; continue; }
    if (swaps >= P.swapsPerMin) break;
    // 2. swap: replace the weakest idle bot only when the newcomer is clearly better (no churn on small differences)
    const gone = new Set(out.demote.map(d => d.bot.mint));
    // rot-stale (owner Dec 5 12:09 AM CT): an idle bot with no fresh reading counts as score 0, so a ready coin replaces it
    // (before, stale bots could only be replaced by a 70+ coin and kept slots for hours).
    const sc0 = b => b.score ?? 0;
    const weakest = hunt.filter(b => idle(b) && !gone.has(b.mint) && (flat(b) || !(b.conf >= P.demoteConfMax))).sort((a, b) => flat(b) - flat(a) || sc0(a) - sc0(b))[0];
    if (!weakest || (!flat(weakest) && c.score < sc0(weakest) + P.swapMargin)) break;
    out.demote.push({bot: weakest, why: flat(weakest) ? `swapped for ${c.symbol}: moves too little to buy (normal hourly swing ${weakest.swing.toFixed(1)}%, needs ${P.flatSwing}%+)` : `swapped for ${c.symbol} (discovery ${c.score} vs ${weakest.score ?? 'no fresh reading'}, buy confidence ${weakest.conf ?? '?'})`});
    out.promote.push({...c, why: `discovery score ${c.score} beat ${weakest.name} (${weakest.score ?? 'stale'}) by ${c.score - sc0(weakest)}`});
    swaps++;
  }
  // 3. Owner (Dec 4 1:35 PM CT, rot-hot-v1): a coin scoring HOT_SCORE+ gets a bot right away (no waiting checks, no
  // swap margin; a coin it just dropped waits 10 min). At the limit it replaces the weakest watched bot with no open trade: no reading
  // (stale) first, then the lowest buy confidence, then the lowest discovery score. Holding/buying bots are never touched,
  // nor bots at 70+ confidence themselves.
  const taken = new Set(out.promote.map(c => c.mint));
  for (const c of cands.filter(c => c.score >= HOT_SCORE && !taken.has(c.mint) && !(mem[c.mint].demotedAt && t - mem[c.mint].demotedAt < 10 * 60e3)).sort((a, b) => (b.upBoth ? 1 : 0) - (a.upBoth ? 1 : 0) || b.score - a.score)) {
    if (free > 0) { out.promote.push({...c, why: `hot: discovery score ${c.score} (${HOT_SCORE}+)`}); free--; continue; }
    if (swaps >= P.swapsPerMin) break;
    const gone = new Set(out.demote.map(d => d.bot.mint)), cf = b => b.conf ?? -1;
    const weakest = hunt.filter(b => idle(b) && !gone.has(b.mint) && (flat(b) || !(b.conf >= HOT_SCORE)))
      .sort((a, b) => flat(b) - flat(a) || (b.score == null) - (a.score == null) || cf(a) - cf(b) || (a.score ?? -1) - (b.score ?? -1))[0];
    if (!weakest) break;
    out.demote.push({bot: weakest, why: `replaced by hot ${c.symbol} (discovery ${c.score}); it had ${weakest.score == null ? 'no fresh reading' : 'discovery ' + weakest.score}, buy confidence ${weakest.conf ?? '?'}`});
    out.promote.push({...c, why: `hot: discovery score ${c.score} replaced ${weakest.name}`});
    swaps++;
  }
  for (const d of out.demote) mem[d.bot.mint].demotedAt = t;
  return out;
}
export const HOT_SCORE = 70;

// Repeat-trading stats per coin from the sell records (history.json trades). A position = one buy and all its sales
// (sales with the same coin and the same entry price). Re-entry = a new buy within 60 min of the previous position's
// last sale; a campaign = positions chained by re-entries within 2 h. Costs are an ESTIMATE (3% of capital per round trip,
// the measured average), labeled as such.
export function repeatStats(trades, positions = []) {
  const confBySig = {}; for (const p of positions) { const c = p.ctx?.conf ?? p.thesis?.entryConf; if (c != null) { if (p.sig) confBySig[p.sig] = c; for (const x of p.partials || []) if (x.sig) confBySig[x.sig] = c; } }
  const by = {};
  for (const t of trades) { if (t.costUnknown) continue; const k = t.coin; const c = by[k] ||= {}; const pk = (t.entry || 0).toPrecision(8); (c[pk] ||= []).push(t); }
  const out = {};
  for (const [coin, groups] of Object.entries(by)) {
    const pos = Object.values(groups).map(g => { g.sort((a, b) => a.at - b.at); const buyAt = Math.min(...g.map(x => x.at - (x.held || 0)));
      const cap = g.reduce((a, x) => a + (x.cost || 0), 0), proceeds = g.reduce((a, x) => a + (x.out || 0), 0);
      return {buyAt, lastSale: g.at(-1).at, cap, proceeds, pnl: proceeds - cap, conf: g.map(x => confBySig[x.sig]).find(c => c != null) ?? null}; }).sort((a, b) => a.buyAt - b.buyAt);
    let reentries = 0, campaigns = 0, prev = null;
    for (const p of pos) { const gap = prev ? p.buyAt - prev.lastSale : Infinity; if (gap <= 60 * 60e3) reentries++; if (gap > 2 * 3.6e6) campaigns++; prev = p; }
    const wins = pos.filter(p => p.pnl > 0), losses = pos.filter(p => p.pnl <= 0), sum = xs => xs.reduce((a, p) => a + p.pnl, 0);
    const withConf = pos.filter(p => p.conf != null), hiConf = withConf.filter(p => p.conf >= 75);
    out[coin] = {positions: pos.length, invested: +pos.reduce((a, p) => a + p.cap, 0).toFixed(2), proceeds: +pos.reduce((a, p) => a + p.proceeds, 0).toFixed(2),
      net: +sum(pos).toFixed(2), estCosts: +(pos.reduce((a, p) => a + p.cap, 0) * 0.03).toFixed(2), winRate: pos.length ? Math.round(wins.length / pos.length * 100) : null,
      avgWin: wins.length ? +(sum(wins) / wins.length).toFixed(2) : null, avgLoss: losses.length ? +(sum(losses) / losses.length).toFixed(2) : null,
      reentries, reentryRate: pos.length > 1 ? Math.round(reentries / (pos.length - 1) * 100) : null, campaigns,
      confKnown: withConf.length, confHiWinRate: hiConf.length ? Math.round(hiConf.filter(p => p.pnl > 0).length / hiConf.length * 100) : null,
      confLoWinRate: withConf.length - hiConf.length ? Math.round(withConf.filter(p => p.conf < 75 && p.pnl > 0).length / (withConf.length - hiConf.length) * 100) : null};
  }
  return out;
}

// Layer D, one purchase path per coin (ChatGPT 10:33 PM): at most ONE bot may trade a given contract. If two configs name
// the same contract (owner + screener, screener + rotating...), the one HOLDING a trade keeps it; otherwise owner > screener
// > rotating. The others are not started (their state files are kept). If two hold, both keep running (never abandon a
// trade) and the conflict is reported.
export function onePerMint(list) {
  const rank = x => (x.holding ? 0 : 10) + (/^dbo-/.test(x.id) ? -1 : /^auto-/.test(x.id) ? 1 : /^bounce-/.test(x.id) ? 2 : 0); // dbo-live-v1: an idle breakout bot (its signal) wins over other idle bots; any bot holding the coin wins over it
  const by = new Map(); for (const x of list) { if (!x.mint) continue; (by.get(x.mint) || by.set(x.mint, []).get(x.mint)).push(x); }
  const drop = new Set(), conflicts = [];
  for (const [mint, xs] of by) {
    if (xs.length < 2) continue;
    xs.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
    const holders = xs.filter(x => x.holding);
    if (holders.length > 1) conflicts.push({mint, ids: holders.map(x => x.id)});
    for (const x of xs.slice(1)) if (!x.holding) drop.add(x.id);
  }
  return {keep: list.filter(x => !drop.has(x.id)), dropped: [...drop], conflicts};
}

// trendrank-v1 (owner Dec 12 4:51-5:11 AM CT, TAG charts: "this is what I look for ... All the timeframes", "not every time
// frame has to be up exactly", "the hour and the day ... close to being up", "moves and is not stale", "I don't like hard
// rules", "Go live now"): a weighted 0-100 score that ranks the hunt list the way the owner picks coins. No hard gates.
// Hour 20 + day 20 (most weight), near its highs 20 (chasing its high), week 12, month 8, moving (hourly swing / volume) 10,
// steady climb 10 (many green hours, no one-candle pump). BTC-themed coins lose 15 when real Bitcoin is down on the day (btc24h).
// h1/d1 = candle rows {t,o,h,l,c,v} (oldest first); ch1h/ch24h in %. Returns null without hourly candles.
export const TREND_V = 'trendrank-v1';
export function trendScore({h1 = [], d1 = [], ch1h = null, ch24h = null, vol24h = null, mcap = null, name = '', btc24h = null} = {}) {
  const H = h1.filter(x => x.c > 0).slice(-25), D = d1.filter(x => x.c > 0);
  if (H.length < 12) return null;
  const parts = {}, last = H[H.length - 1].c;
  if (ch1h == null) ch1h = H.length >= 2 ? (last / H[H.length - 2].c - 1) * 100 : 0;
  if (ch24h == null) ch24h = (last / H[0].c - 1) * 100;
  parts.hour = ch1h >= 1 ? 20 : ch1h >= 0 ? 14 : ch1h >= -1 ? 8 : ch1h >= -3 ? 3 : 0;
  parts.day = ch24h >= 5 ? 20 : ch24h >= 0 ? 12 + 1.6 * ch24h : ch24h >= -3 ? 6 : 0;
  const dc = k => D.length > k ? D[D.length - 1 - k].c : null, dl = D.length ? D[D.length - 1].c : null;
  const w = dc(7), m = dc(30);
  parts.week = w && dl ? (dl > w * 1.1 ? 12 : dl > w ? 9 : dl > w * 0.95 ? 4 : 0) : 4;
  parts.month = m && dl ? (dl > m ? 8 : dl > m * 0.85 ? 3 : 0) : 3;
  const hi = Math.max(...(D.length ? D.slice(-90).map(x => x.h || x.c) : H.map(x => x.h || x.c)), ...H.map(x => x.h || x.c)), near = last / hi;
  parts.highs = near >= 0.9 ? 20 : near >= 0.75 ? 14 : near >= 0.5 ? 7 : near >= 0.3 ? 3 : 0;
  const ch = []; for (let i = 1; i < H.length; i++) ch.push(H[i].c / H[i - 1].c - 1);
  const swing = ch.reduce((s, x) => s + Math.abs(x), 0) / ch.length * 100, turn = vol24h > 0 && mcap > 0 ? vol24h / mcap : null;
  parts.moving = Math.min(10, (swing >= 2 ? 6 : swing >= 1 ? 3 : 0) + (turn == null ? 2 : turn >= 0.3 ? 4 : turn >= 0.1 ? 2 : 0));
  const green = ch.filter(x => x > 0).length, big = Math.max(...ch) * 100, off24 = (1 - last / Math.max(...H.map(x => x.c))) * 100;
  parts.steady = (big <= 20 ? 3 : 0) + (off24 < 25 ? 2 : 0) + (green >= ch.length * 0.56 ? 5 : green >= ch.length / 2 ? 3 : green >= ch.length * 0.4 ? 1 : 0);
  if (/(^|[^a-z])(btc|bitcoin|sats?)([^a-z]|$)/i.test(name || '') && btc24h != null && btc24h < 0) parts.btc = -15;
  const score = Math.max(0, Math.round(Object.values(parts).reduce((s, x) => s + x, 0)));
  return {v: TREND_V, score, parts, ch1h: +ch1h.toFixed(1), ch24h: +ch24h.toFixed(1), near: +near.toFixed(2), swing: +swing.toFixed(1), green, n: ch.length, big: +big.toFixed(1)};
}
