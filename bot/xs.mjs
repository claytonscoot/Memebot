// Frozen exit policies (xs-v1), shared by the bot threads (funded-entry exit shadow + comparison log) and the server
// (parked-coin comparison records). Moved here unchanged from steady.mjs on Dec 4 so the server can run the SAME
// policies on parked coins. Paper only: nothing here sells anything.
// ONE cost schedule (c1, Dec 4), measured on 52 funded round trips against 5-min market prices: 2.72% of capital
// (median 2.0%); buy side alone median +1.11% above market. Schedule: 1.35% per SIDE (buy and sell) + $0.01 network
// per transaction = 2.7% + $0.02 per round trip. A paper entry at a MARKET price pays the buy side (buyCost); an
// entry at a real fill price (funded exit shadow) already contains it. Before Dec 4 (xs-v1) only 1.5% + $0.002 per
// sale was charged, so paper entries at market prices were ~1.2% too cheap.
export const XS_VERSION = 'xs-v1d', XS_COST = 0.0135, XS_NET = 0.01, XS_HORIZON = 24 * 3.6e6, COST_SCHEDULE = 'c1: 1.35%/side + $0.01/tx';
export const XS_POL = {
  J: {},                                                        // live incumbent: half-gain lock from the arm level, a third at the target, then 12% trail
  W3: {swingK: 1.5, swingMin: 4},                               // lock may give back 1.5x hourly swing (never under break-even) when the swing is 4%+
  X2: {tpFrac: 0.5, trail: 20},                                 // runner: half at the target, rest on a 20% trail (whole position must stay >= break-even)
  CONF1: {confExit: 45, confKeep: 75},                          // after the lock arms: sell all if confidence v2 < 45; keep only 1/3 of the gain if >= 75
  TF1: {byTf: true},                                            // scalp: arm 4%, keep 2/3 of gain; intraday: J; day/swing: arm 10%, keep 1/3, 15% trail
  HYB1: {swingK: 1.5, swingMin: 4, confExit: 45, runnerMin: 7}, // W3 lock + CONF1 exit (V2 < 45, live only) + at the target: a THIRD if the position is $7+, ALL of it if under $7
  // xs-v1d (Dec 4, Muse Addendum 6 item 7; research shadows only, see MEMEBOT_HYB1_PREREG_DEC4.json):
  HYB1R: {swingK: 1.5, swingMin: 4, runnerMin: 7},              // HYB1 exactly as replayed (no confidence exit): the pre-registered test policy
  ALLTP: {tpFrac: 1},                                           // J but sell ALL at the target (exploratory: found after the replay, not a pre-registered test)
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
export const CMP_VERSION = 'cmp-v1d', CMP_EVERY = 60 * 60e3, CMP_SIZE = 10, CMP_H = [15, 30, 60, 240, 360, 720, 1440];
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

// ---------- Funded entry helpers, rules 2026-12-04b (pure; tested by bot/test/entry-tests.mjs) ----------
// Owner-approved Dec 4 (7:23 AM CT for 04a; ~8 AM CT for vc-dir-v1 via Muse Addendum 6 item 1).
export const VC_VERSION = 'vc-dir-v1'; // volume-climax +5 only with buying direction
// Demand adjustments to V1 confidence from the dem-v1 snapshot (Jupiter tokens/v2 stats + DexScreener volume), all taken
// at decision time. Returns {pts, adj, yes, no}. Missing or stale (>120 s) data gives NO points at all (adj.fresh=false).
// PROVISIONAL, UNCALIBRATED thresholds (Dec 4): 55% buy share, 1.2x organic pace and 4x volume were set by judgment when
// the owner asked for action, not fitted to data. 4x matches the review's "four times normal volume"; 1.2x ("20% above
// the 6-hour pace") and 55% were picked as "clearly above even". Re-check them at the cmp-v1 checkpoint before relying on them.
export function demandAdj(d, nowMs = Date.now()) {
  const adj = {fresh: false}, yes = [], no = []; let pts = 0;
  const fresh = !!(d && d.at && nowMs - d.at < 120e3 && nowMs >= d.at - 5e3); adj.fresh = fresh;
  if (!fresh) return {pts, adj, yes, no};
  const s1 = d.s1h, s6 = d.s6h, s5 = d.s5m;
  const sh = s => { const bv = s?.buyVolume, sv = s?.sellVolume; return bv != null && sv != null && bv + sv > 0 ? bv / (bv + sv) : null; };
  const share = sh(s1), net1 = s1?.numNetBuyers, buying1h = share != null && share > 0.55 && net1 != null && net1 > 0;
  if (s1) {
    if (buying1h) { pts += 5; adj.netBuyers = 5; yes.push('net buyers this hour (' + Math.round(share * 100) + '% buy volume)'); }
    const ob1 = s1.numOrganicBuyers, ob6 = s6?.numOrganicBuyers; if (ob1 != null && ob6 > 0 && ob1 > ob6 / 6 * 1.2) { pts += 3; adj.organic = 3; yes.push('organic buyers picking up'); }
    if ((s1.holderChange ?? 0) < 0) { pts -= 5; adj.holders = -5; no.push('holders falling this hour (−5)'); }
    if ((s1.liquidityChange ?? 0) <= -5) { pts -= 5; adj.liq = -5; no.push('liquidity falling (' + s1.liquidityChange.toFixed(0) + '% this hour, −5)'); }
  }
  // vc-dir-v1: volume alone earns nothing. +5 only if the spike is BUYING: Jupiter 5-min stats show net buyers > 0 and buy
  // volume > sell volume; if those 5-min fields are missing, the 1-hour test (buy share > 55% and net buyers > 0).
  // No direction data = no +5. The P2 prospective test (MEMEBOT_CMP_PREREG_DEC4.json) stays frozen as volume-only.
  const v5 = d.ds?.volume?.m5, v6 = d.ds?.volume?.h6, climax = v5 > 0 && v6 > 0 ? v5 * 72 / v6 : null;
  if (climax != null && climax >= 4) {
    const sh5 = sh(s5), net5 = s5?.numNetBuyers;
    const dir = sh5 != null && net5 != null ? (sh5 > 0.5 && net5 > 0 ? '5m' : null) : (buying1h ? '1h' : null);
    adj.climax = {x: Math.round(climax * 10) / 10, v: VC_VERSION, dir: dir || 'denied', share5: sh5 == null ? null : Math.round(sh5 * 100), net5: net5 ?? null, pts: dir ? 5 : 0};
    if (dir) { pts += 5; yes.push('buying volume climax (' + climax.toFixed(1) + 'x its 6-h pace, ' + dir + ' net buyers)'); }
    else no.push('volume climax ' + climax.toFixed(1) + 'x but not net buying (no +5)');
  }
  adj.net = pts;
  return {pts, adj, yes, no};
}
// % above the lowest price of the last 6 hours. h1 = hourly candles [openTime, high, low, close] as downloaded so far
// (the forming hour included, so nothing from after nowMs can be in it); hist = the bot's own [time, price] ticks.
// Candles or ticks stamped after nowMs are ignored.
// Coverage (rules 2026-12-04c, owner-approved Dec 4 ~08:06 CT, "Everything pending" Job 1b + Job 3 candle feed):
//  - 'candles': 4+ hourly candles open inside the window; or the download reaches back before the window (GeckoTerminal
//    leaves out hours with NO trades, so a missing hour means the price did not move: the last close before the window is
//    carried in as the low's starting point). This is the fix for thin coins like CatBoy (2 candles in 6 h, gaps = no trades).
//    The carry rule needs a FRESH download (barsAt within 90 min): in a stale download a missing hour means 'not fetched'.
//  - 'ticks': otherwise, the bot's own price ticks spanning >= 3.9 h of the window (the bot keeps 4 h of its own prices).
//  - null: neither. Funded buys are then SKIPPED ("no 6-hour low yet"); see entryQuality() in steady.mjs.
export function low6hInfo(h1, hist, price, nowMs = Date.now(), barsAt = nowMs) {
  const from = nowMs - 6 * 3.6e6, all = (h1 || []).filter(b => b[0] <= nowMs), c = all.filter(b => b[0] >= from);
  const before = all.filter(b => b[0] < from), carry = before.length ? before[before.length - 1][3] : null;
  const own = (hist || []).filter(([t]) => t >= from && t <= nowMs);
  const ownSpanH = own.length ? (nowMs - own[0][0]) / 3.6e6 : 0;
  const freshDl = barsAt != null && nowMs - barsAt <= 90 * 60e3 && barsAt <= nowMs + 5e3;
  const cover = c.length >= 4 || (carry > 0 && freshDl) ? 'candles' : ownSpanH >= 3.9 ? 'ticks' : null;
  if (!cover || !(price > 0)) return {pct: null, cover, n: c.length, ownSpanH: Math.round(ownSpanH * 10) / 10};
  const lows = [...c.map(b => b[2]), ...own.map(x => x[1])]; if (cover === 'candles' && c.length < 4 && carry > 0 && freshDl) lows.push(carry);
  const lo = lows.length ? Math.min(...lows) : null;
  return {pct: lo > 0 && Number.isFinite(lo) ? (price / lo - 1) * 100 : null, cover, n: c.length, ownSpanH: Math.round(ownSpanH * 10) / 10};
}
export function aboveLow6hPure(h1, hist, price, nowMs = Date.now(), barsAt = nowMs) { return low6hInfo(h1, hist, price, nowMs, barsAt).pct; }
// Buy-size score (rules 2026-12-04c, Muse checklist #4): demand/climax points can never raise the size tier.
export function sizeScore(score, scoreOld) { return Math.min(score, scoreOld ?? score); }
// Owner (Dec 3): high (75+) = 25% of the total balance, medium (50-74) = 15%, low = buyPct (default 10%). $20/coin hard cap applies after.
// size-35-20 (owner Dec 7 6:20 AM CT "1. Yes" to "size 35/20/10"): confidence 75+ = 35% of the account, 50-74 = 20%, else 10% (was 25/15/10).
export function sizePct(sz, buyPct) { return sz >= 75 ? 35 : sz >= 50 ? 20 : (buyPct ?? 10); }
// Rules 2026-12-04d (owner, Dec 4 8:24 AM CT): the per-coin daily buy limit counts only LOSING buys. A buy whose whole
// position closed with net profit after costs does not count; break-even, a loss or an unknown cost does. An open position
// counts as one pending buy. The limit itself (maxBuysPerDay, 4 on the main bots) is unchanged.
export const BUYLIM_VERSION = 'buylim-v1';
// Rules 2026-12-04e (owner, Dec 4 8:57 AM CT): the $20 per-coin cap also applies to the FIRST buy (adds were already capped).
// big85-v2 (owner Dec 10 5:29 AM CT "Yes" to "at confidence 85+, use up to 75% of the free cash, with no fixed $50";
// "I don't want that to be a hard rule ... when confidence is high it can buy most of the available balance"): a size
// score of 85+ buys max(normal size, 75% of free cash). Never blocks a buy. Env BIG85=off reverts. (v1 was a fixed $50.)
export const BIG85_VERSION = 'big85-v2', BIG85_ON = process.env.BIG85 !== 'off', BIG85_CONF = 85, BIG85_CASH_PCT = 75;
export function big85Spend(spend, sz, cash, on = BIG85_ON) { return on && sz >= BIG85_CONF && cash > 0 ? Math.max(spend, cash * BIG85_CASH_PCT / 100) : spend; }
export const COIN_CAP_USD = 20;
export function capFirstBuy(spend, cap = COIN_CAP_USD) { return Math.min(spend, cap); }
export function countsAsLosingBuy(wholePnl) { return !(wholePnl > 0); }
export function dailyBuyLimitHit(lossBuys, hasOpen, max) { return (lossBuys || 0) + (hasOpen ? 1 : 0) >= max; }

// Job 1d (owner, Dec 4 ~12:07 PM CT; ceiling "Don't go past 18%"): initial stop for NEW buys = normal hourly swing + 3
// points, never past -18%. The swing-fit buy check blocks a coin whose swing leaves under 2.5 points of cushion (over 15.5%).
export const SWSTOP_VERSION = 'swstop-v1', SWSTOP_CUSHION = 3, SWSTOP_CEIL = 25, SWSTOP_MIN_CUSHION = 2.5;
// swstop-min12 (owner Dec 9 6:03 PM CT "I'm tired of selling these small losses we need to go back to the bigger stop"):
// new trades' stop is never tighter than -12% (swing + 3 when that is bigger, still never past -18%). Env SWSTOP_MIN=0 reverts.
export const SWSTOP_MIN = Number((typeof process !== 'undefined' && process.env?.SWSTOP_MIN) ?? 25); // stop25-v1 (owner Dec 10 8:19 PM CT "Change the stop loss to 25% hard stop" + "37 for two" + "Yes"): new trades -25% (TWO -37%) // Dec 9 10:30 PM CT owner "Move the 12% back to 18%": new trades' stop is -18% (NIO -18..-20%)
export const swingStopFor = (sw, ceil = SWSTOP_CEIL, min = SWSTOP_MIN) => sw == null || !Number.isFinite(sw) ? null : Math.round(Math.min(Math.max(ceil, min), Math.max(min, Math.max(3, sw) + SWSTOP_CUSHION)) * 10) / 10;
export const swingTooBig = (sw, ceil = SWSTOP_CEIL) => sw > ceil - SWSTOP_MIN_CUSHION;
// Per-coin stop ceiling overrides (owner, Dec 4 ~10:31 PM CT: "just do it for Nio not others"). Every other coin keeps -18%.
export const SWSTOP_COIN_CEIL = {'7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump': 37}; // stop25-v1: TWO -37% (owner Dec 10 8:45 PM CT "Change it to 37%", briefly -35 in fa2b669) (NIO -20 / OPCAT -22 overrides removed: the -25% default is wider)
export const SWSTOP_COIN_MIN = {'7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump': 37}; export const swMinFor = mint => SWSTOP_COIN_MIN[mint] ?? SWSTOP_MIN; // NIO; OPCAT -22% (owner Dec 9 11:22 PM CT "increase it for Opcat": hourly swing ~18%)
export const swCeilFor = mint => SWSTOP_COIN_CEIL[mint] ?? SWSTOP_CEIL;

// ---------- Momentum mode (owner, Dec 4 ~1:03 PM CT: "those are the winners we need to get in ... wait for a slight
// pullback depending on what chart says"; "enact this now"; "dont cap it to 10"). mom-v1. Buys runners on a pullback:
//  strength: 25%+ above the 6-hour low, up on the day and on the hour
//  pullback: price has come down from its last-60-min high by half the coin's normal hourly swing (at least 4%, at
//            most 12%), but not more than 2.5x that (a collapse is not a pullback)
//  turn: price is 1.5%+ off the pullback low and higher than 2 min ago, with more buyers than sellers (5 min)
//  stop: 3% under the pullback low, never past -18% (and at least 4% under the entry)
//  take-profit: the whole position at +50% (Jupiter limit order when the key is set; otherwise a market sale at +50%)
export const MOM_VERSION = 'mom-v2', MOM_TP_PCT = 50, MOM_MIN_UP6 = 25, MOM_BE_PCT = 10, MOM_TRAIL_AT = 20, MOM_TRAIL_PCT = 20;
export function momSignal({price, top, lowSinceTop, prev2m, swing, up6, ch1h, ch24h, buy5m, sell5m}) {
  const no = why => ({ok: false, why});
  if (!(up6 >= MOM_MIN_UP6)) return no('not a runner (' + (up6 == null ? '?' : up6.toFixed(0)) + '% above the 6-hour low, needs 25%+)');
  if (!(ch24h > 0)) return no('not up on the day');
  if (!(ch1h > 0)) return no('not up on the hour');
  if (!(top > 0) || !(lowSinceTop > 0) || !(swing > 0)) return no('chart not ready');
  const pb = Math.min(12, Math.max(4, swing / 2)), off = (1 - price / top) * 100, depth = (1 - lowSinceTop / top) * 100;
  if (depth + 1e-9 < pb) return no('waiting for a ' + pb.toFixed(1) + '% pullback from the recent high (now ' + Math.max(0, off).toFixed(1) + '%)');
  if (depth > Math.min(30, pb * 2.5)) return no('pulled back ' + depth.toFixed(1) + '%, too deep for a pullback (limit ' + Math.min(30, pb * 2.5).toFixed(1) + '%)');
  if (!(price >= lowSinceTop * 1.015)) return no('pulled back ' + depth.toFixed(1) + '%, waiting for a 1.5% turn up off the low');
  if (!(prev2m > 0 && price > prev2m)) return no('turn not holding (price not higher than 2 min ago)');
  if (!(buy5m > sell5m)) return no('more sellers than buyers (5 min)');
  const stop = Math.min(price * 0.96, Math.max(lowSinceTop * 0.97, price * 0.82));
  return {ok: true, why: 'runner ' + up6.toFixed(0) + '% over the 6-hour low, pulled back ' + depth.toFixed(1) + '% (target ' + pb.toFixed(1) + '%), turned up', pb, depth, stop, stopPct: (1 - stop / price) * 100, tp: price * (1 + MOM_TP_PCT / 100)};
}

// mom-v2 (Dec 4, owner: "trailing stop loss ... dont put hard caps on how much we can make"). Replay on the owner's 26
// runner coins: breakout entries beat pullback entries (-1.5% vs -4.5% a trade), best exit = break-even at +10%, then a
// 20% trailing stop once up 20%, no cap. Entry: a runner (25%+ over the 6-hour low, up on the hour and the day) breaks
// above its high of the past hour with 5-minute volume at least 2x its normal 5-minute volume and more buying than selling.
// Stop 3% under the 15-minute low, between -4% and -18%.
export function momBreakout({price, hiPrev1h, low15, up6, ch1h, ch24h, buy5m, sell5m, buy1h, sell1h}) {
  const no = why => ({ok: false, why});
  if (!(up6 >= MOM_MIN_UP6)) return no('not a runner (' + (up6 == null ? '?' : up6.toFixed(0)) + '% above the 6-hour low, needs 25%+)');
  if (!(ch24h > 0)) return no('not up on the day');
  if (!(ch1h > 0)) return no('not up on the hour');
  if (!(hiPrev1h > 0) || !(low15 > 0)) return no('chart not ready');
  if (!(price > hiPrev1h)) return no('waiting for a break above the 1-hour high (' + ((hiPrev1h / price - 1) * 100).toFixed(1) + '% away)');
  const v5 = (buy5m || 0) + (sell5m || 0), v1 = (buy1h || 0) + (sell1h || 0);
  if (!(v1 > 0) || !(v5 >= 2 * v1 / 12)) return no('breakout without a volume surge (5-min volume ' + (v1 > 0 ? (v5 / (v1 / 12)).toFixed(1) : '?') + 'x normal, needs 2x)');
  if (!(buy5m > sell5m)) return no('more selling than buying (5 min)');
  const stop = Math.min(price * 0.96, Math.max(low15 * 0.97, price * 0.82));
  return {ok: true, why: 'runner ' + up6.toFixed(0) + '% over the 6-hour low broke its 1-hour high on ' + (v5 / (v1 / 12)).toFixed(1) + 'x volume', stop, stopPct: (1 - stop / price) * 100};
}
// Trailing exit for a momentum trade. Returns the stop level now: the starting stop, raised to break-even (+1.5%) once the
// peak reached +10%, and to 20% under the peak once the peak reached +20%. It never goes down.
// momkeep-v1 (owner Dec 5 10:42 PM CT, "Yes do it"): once a momentum trade's peak is +15% or more, the floor also keeps 40%
// of the peak gain (entry + 0.4 x (peak - entry)). Break-even and the 20% trail are unchanged; the highest level wins.
export const MOMKEEP_VERSION = 'momkeep-v1', MOM_KEEP_AT = 15, MOM_KEEP_FRAC = 0.4;
export function momKeepLevel({entry, peak, on = true}) { return on && peak >= entry * (1 + MOM_KEEP_AT / 100) ? entry + MOM_KEEP_FRAC * (peak - entry) : 0; }
export function momStopNow({entry, stop, peak, keep = true}) {
  let s = stop;
  s = Math.max(s, momKeepLevel({entry, peak, on: keep}));
  if (peak >= entry * (1 + MOM_BE_PCT / 100)) s = Math.max(s, entry * 1.015);
  if (peak >= entry * (1 + MOM_TRAIL_AT / 100)) s = Math.max(s, peak * (1 - MOM_TRAIL_PCT / 100));
  return s;
}

// mom-norebuy-v1 (Dec 4): true when this coin had a losing momentum sale on the same day (dayKey = the bot's own day).
export function momLostToday(closed, dayKey, t) { const d = dayKey(t); return (closed || []).some(c => c && c.mom && c.pnl != null && c.pnl < 0 && dayKey(c.at) === d); }

// minmc-v1 (Dec 4): block a NEW buy when market cap is known and under the minimum. all=false: only screener/bounce coins.
export function minMcBlocks({on, all, screener, mcap, min = 1e6}) { return !!on && (!!all || !!screener) && Number.isFinite(mcap) && mcap < min; }

// minloss-v1 (Dec 4): hold back a sale that would book a loss smaller than minUsd, unless the reason is a hard danger exit.
export function minLossHolds(wholePnl, why, minUsd, hardRe) { return Number.isFinite(wholePnl) && wholePnl < 0 && wholePnl > -minUsd && !hardRe.test(String(why || '')); }
