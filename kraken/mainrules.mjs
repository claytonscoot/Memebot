// Stock FOMO paper books follow the MAIN Solana bot's live rules (owner Dec 8 8:25 AM CT: "same rules as the main bot").
// Copied (stock versions):
//   buy needs confidence 70+ (stock score 80% + market 20%; unknown market = down market = 0)
//   size: 35% of the book at confidence 75+, 20% at 50-74, 10% below (all-in book: whole balance, unchanged)
//   stop = hourly swing + 3 points, never past -18%
//   break-even: once the trade has been +10%, stop moves to entry +1.5%
//   keep-half: once +10%, sell if it gives back to half of the best gain (only above break-even)
//   step-add: $10 more at every +15% over the first buy, each add has its own 20% trail; no coin cap
//   minimum hold: a losing sale needs the trade 15+ min old (the 25%-of-cost minimum loss was turned OFF Dec 8 8:32 AM CT)
//   minimum profit: a winning sale waits until the trade has once been up $1
//   after a loss: no re-buy of that stock for 4 h, then it needs confidence +5 (75+) for the rest of the day
// Kept from the stock FOMO version: sell when confidence stays under 40 twice in a row (counts as a normal sale,
// so it obeys the minimum loss / minimum profit rules above).
export const R = {buyConf: 70, holdMin: 15, lossPct: 0, lossMin: 0, lossMax: 5,   // owner Dec 8 8:32 AM CT: 25% minimum loss OFF (15-min hold kept)
  profitUsd: 1, be: 0.10, beFloor: 0.015,
  keepFrom: 0.10, stepPct: 0.15, stepUsd: 10, stepTrail: 0.20, stopCap: 18, swingAdd: 3, lossBlockH: 4, lossConfAdd: 5};

export function sizeUsd(cash, equity, conf, allIn) {
  if (allIn) return cash;
  const pct = conf >= 75 ? 0.35 : conf >= 50 ? 0.20 : 0.10;
  return Math.min(cash, equity * pct);
}

// Hourly swing = median (high - low) / low of the last 24 one-hour bars, in %.
export function swingStopPct(h1) {
  const r = (h1 || []).slice(-25, -1).map(b => (b.h - b.l) / b.l * 100).filter(x => x > 0).sort((a, b) => a - b);
  const sw = r.length ? r[Math.floor(r.length / 2)] : 5;
  return Math.round(Math.min(R.stopCap, sw + R.swingAdd) * 10) / 10;
}

// Decide what to do with one open position at the current bid. Returns {sell: reason|null, lots: [indexes to sell],
// add: true|false}. Never mutates cash; the caller books the trades.
export function decide(p, bid, now, cashFree) {
  p.high = Math.max(p.high, bid);
  const lotsQty = (p.lots || []).reduce((a, l) => a + l.qty, 0), lotsCost = (p.lots || []).reduce((a, l) => a + l.cost, 0);
  const pnl = (p.qty + lotsQty) * bid - (p.cost + lotsCost);
  if (p.qty * bid - p.cost >= R.profitUsd) p.hit1 = true;
  const gain = bid / p.entry - 1, best = p.high / p.entry - 1, age = (now - p.at) / 60e3;
  let stop = p.entry * (1 - p.stopPct / 100);
  if (best >= R.be) stop = Math.max(stop, p.entry * (1 + R.beFloor));
  let why = '';
  if (bid <= stop) why = best >= R.be ? 'break-even stop (+1.5%)' : `stop -${p.stopPct}%`;
  else if (best >= R.keepFrom && gain <= best / 2 && gain > R.beFloor) why = `kept half of the best gain (+${(best * 100).toFixed(1)}%)`;
  else if (p.low >= 2) why = `confidence dropped to ${p.conf}`;
  if (why) {
    if (pnl < 0) {
      const need = Math.min(R.lossMax, Math.max(R.lossMin, (p.cost + lotsCost) * R.lossPct));
      if (age < R.holdMin) { p.wait = `${why}: waiting, trade only ${Math.round(age)} min old (needs 15)`; why = ''; }
      else if (-pnl < need) { p.wait = `${why}: waiting, down $${(-pnl).toFixed(2)} (loss sale needs $${need.toFixed(2)})`; why = ''; }
    } else if (!p.hit1) { p.wait = `${why}: waiting, never been up $1 yet`; why = ''; }
  }
  if (why) p.wait = '';
  const lots = [];
  (p.lots || []).forEach((l, i) => { l.high = Math.max(l.high, bid); if (bid <= l.high * (1 - R.stepTrail)) lots.push(i); });
  const nAdds = p.adds || 0;
  const add = !why && cashFree >= R.stepUsd && bid >= p.entry * (1 + R.stepPct * (nAdds + 1));
  return {sell: why || null, lots, add};
}

// Market 0-100 = 70% day breadth + 30% hour breadth over the watched stocks. Unknown = 0 (owner: unknown = down).
export function marketScore(rows) {
  const d = rows.filter(r => r.prevClose && r.px), h = rows.filter(r => r.hourAgo && r.px);
  if (!d.length || !h.length) return 0;
  const day = d.filter(r => r.px > r.prevClose).length / d.length, hour = h.filter(r => r.px > r.hourAgo).length / h.length;
  return Math.round(100 * (0.7 * day + 0.3 * hour));
}

// ---- Dec 9 memecoin rules, copied to the stock FOMO paper books (owner Dec 9 8:20 PM CT: "update the rules over there with
// the ones we have here"). The Dec 8 version above keeps running in a comparison book (S.fomoOld). Paper only.
//   swstop-min18: stop -18% (memecoin 09k, Dec 9 evening: owner moved the 12% back to 18%)
//   floor3 + trail4: once up +4%, stop = max(entry +3%, best price - trail), trail = stop % clamped 7-20  (memecoin 08a/09g)
//   minnet1: a winning sale needs $1+ net (bid already includes slippage; Alpaca has no commission)  (memecoin 09i)
//   kept: keep-half after +10% (above the +3% floor), step-add $10 per +15%, 15-min hold on loss sales, conf<40 twice.
// Dec 10 (memecoin rules copied, owner Dec 10 12:07 PM CT): buys need confidence 80+ (checked again when the order fills);
// at most 2 open trades until midnight CT, each buy = free cash split over the free slots; every profit sale incl. add lots needs
// $1+ net; trades bought at 80+ sell at -25% or when confidence stays under 70 (2 one-minute checks in a row).
export const R10 = {buyConf: Number(process.env.STK_BUY_CONF ?? 70),   // owner Dec 10 1:53 PM CT: stocks back to 70 (memecoin stays 80)
   maxOpen: 2, maxOpenUntil: Date.parse(process.env.STK_MAX2_UNTIL || '2026-12-11T06:00:00Z'), hiStop: 25, hiExitConf: 70};
export const R9 = {stopMin: 18, floorAt: 0.04, floor: 0.03, trailMin: 7, trailMax: 20, netUsd: 1, lossBlockH: 6, planMin: Number(process.env.STK_PLAN_MIN ?? 60), lowMin: Number(process.env.STK_LOW_MIN ?? 5)};   // owner Dec 10 4:21 PM CT: confidence exit needs a low score for 5 minutes (was 2 checks)
export function swingStopPct9(h1) { return Math.round(Math.min(R.stopCap, Math.max(R9.stopMin, swingStopPct(h1))) * 10) / 10; }
// Stock plan package (owner Dec 11 10:10 AM CT "Yes"): buy only with 4%+ room to the next high, half limit sell at that
// target on Alpaca, and once +4% a TIGHT trail: quick plays (outside regular hours or up 50%+ today) 5% under the best,
// swing plays 8% (was the stop % clamped 7-20, so trades bought at confidence 70+ trailed 20%). The +3% floor stays.
// STK_PKG=off restores the old trail (and turns off the room check and half limit in server/alpaca-live).
export const PKG_ON = () => process.env.STK_PKG !== 'off';
export const pkgType = p => p.ptype || ((+p.dayGain || 0) >= 50 ? 'quick' : 'swing');
export function trailPct(p) { return PKG_ON() ? (pkgType(p) === 'quick' ? 5 : 8) : (p.trail ||= Math.max(R9.trailMin, Math.min(R9.trailMax, p.stopPct))); }
export function decide9(p, bid, now, cashFree) {
  p.high = Math.max(p.high, bid);
  const lotsQty = (p.lots || []).reduce((a, l) => a + l.qty, 0), lotsCost = (p.lots || []).reduce((a, l) => a + l.cost, 0);
  const pnl = (p.qty + lotsQty) * bid - (p.cost + lotsCost);
  const gain = bid / p.entry - 1, best = p.high / p.entry - 1, age = (now - p.at) / 60e3;
  let stop = p.entry * (1 - p.stopPct / 100), why = '';
  if (best >= R9.floorAt) { p.trail = trailPct(p); stop = Math.max(stop, p.entry * (1 + R9.floor), p.high * (1 - p.trail / 100)); }
  if (bid <= stop) why = best >= R9.floorAt ? (stop > p.entry * (1 + R9.floor + 0.005) ? `trail after +4% (${p.trail}% under the best)` : 'profit floor +3% (after +4%)') : `stop -${p.stopPct}%`;
  else if (best >= R.keepFrom && gain <= best / 2 && gain > R9.floor) why = `kept half of the best gain (+${(best * 100).toFixed(1)}%)`;
  else if (p.low >= 2 && p.lowSince && now - p.lowSince >= R9.lowMin * 60e3) why = `confidence dropped to ${p.conf} (low for ${R9.lowMin}+ min)`;
  // Owner Dec 11 10:01 AM CT: "we just don't sell for a loss right now ... I can manually tell you if I want to sell one".
  // STK_NO_LOSS_SELL=on (default on): no rule sells a trade at a loss. Only the real account's -25% emergency stop (Alpaca
  // price) and owner-requested sales (STK_SELL_NOW) can sell a loser. STK_NO_LOSS_SELL=off restores the normal exits.
  if (why && pnl < 0 && process.env.STK_NO_LOSS_SELL !== 'off') { p.wait = `${why}: holding (no loss sales until the exits are fixed; owner can ask to sell)`; why = ''; }
  if (why) {
    if (pnl < 0) { if (age < R.holdMin) { p.wait = `${why}: waiting, trade only ${Math.round(age)} min old (needs 15)`; why = ''; } }
    else if (pnl < R9.netUsd) { p.wait = `${why}: waiting, only +$${pnl.toFixed(2)} net (a gain sale needs $1+)`; why = ''; }
  }
  if (why) p.wait = '';
  const lots = [];
  (p.lots || []).forEach((l, i) => { l.high = Math.max(l.high, bid); const lp = l.qty * bid - l.cost; if (bid <= l.high * (1 - R.stepTrail) && !(lp >= 0 && lp < R9.netUsd)) lots.push(i); });   // Dec 10: profit lot sales need $1+ too
  const nAdds = p.adds || 0;
  const add = !why && cashFree >= R.stepUsd && bid >= p.entry * (1 + R.stepPct * (nAdds + 1));
  return {sell: why || null, lots, add};
}
