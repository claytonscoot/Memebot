// FOMO v2 paper run (owner Dec 6 ~10:15 PM CT: "new rules for Fomo buying only so we can see it in the paper trade").
// PAPER ONLY: no wallet, no keys, nothing is bought or sold. 60 minutes.
// Wider search: Jupiter's hot lists (trending / organic / most traded, 5 min + 1 hour, and brand-new coins),
// minus every coin our live bots already watch or hold. Own looser rules (no $1M minimum, no 1-day age, no confidence).
const J = 'https://lite-api.jup.ag', S = 'https://memebot-live-bots.onrender.com/state/';
const R = {
  minLiq: 10000, minMc: 30000, maxMc: 20e6, minHolders: 100, maxTop10: 50, // hard safety only
  ch5m: 5, minVol5m: 5000, buyRatio: 1.2,                                  // entry: up 5%+ in 5 min, $5K+ traded, buyers 1.2x sellers
  maxOpen: 5, size: 10, cost: 3, reentryMin: 30,
  stop: 18, beAt: 15, be: 1.5, halfAt: 100, trailFrom: 30, trail: 25,       // exits
};
const END = Date.now() + 61 * 60e3, sleep = ms => new Promise(r => setTimeout(r, ms));
const say = s => console.log(new Date(Date.now() - 6 * 3.6e6).toISOString().slice(11, 19) + ' ' + s);
const get = async u => { try { const r = await fetch(u, {headers: {accept: 'application/json'}}); return r.ok ? await r.json() : null; } catch (e) { return null; } };
const n = x => (x == null || x === '' || isNaN(+x)) ? null : +x;
const K = x => x == null ? '?' : x >= 1e6 ? '$' + (x / 1e6).toFixed(2) + 'M' : '$' + Math.round(x / 1e3) + 'K';

// coins our live bots already watch or hold (skipped)
const ours = new Set();
async function loadOurs() {
  const act = await get(S + 'bounce-data/active.json') || [], auto = await get(S + 'auto-data/coins.json') || [];
  for (const x of [...act, ...auto]) if (x?.mint) ours.add(x.mint);
  for (const f of ['si-data/si.json', 'job-data/job.json', 'steady-data/steady.json', 'lean-data/lean.json', 'warren-data/warren.json', 'stank-data/stank.json', 'float-data/float.json']) {
    const s = await get(S + f); const m = s?.cfg?.mint || s?.cfg?.coin || s?.mint; if (m) ours.add(m);
  }
  for (const x of act) { if (!x?.mint && x?.key) { const s = await get(S + 'bounce-data/' + x.key + '.json'); const m = s?.cfg?.mint || s?.cfg?.coin; if (m) ours.add(m); } }
}

const LISTS = ['toptrending/5m', 'toporganicscore/5m', 'toptraded/5m', 'toptrending/1h', 'recent'];
const why = {}, seen = {}, listOk = {};
function check(t) {
  const s5 = t.stats5m || {}, a = t.audit || {};
  const c = {mint: t.id, symbol: t.symbol, mcap: n(t.mcap ?? t.fdv), liq: n(t.liquidity), holders: n(t.holderCount), top10: n(a.topHoldersPercentage),
    ch5m: n(s5.priceChange), ch1h: n(t.stats1h?.priceChange), buyVol: n(s5.buyVolume) || 0, sellVol: n(s5.sellVolume) || 0,
    organic: t.organicScoreLabel || '?', created: Date.parse(t.firstPool?.createdAt || t.createdAt || '') || null, px: n(t.usdPrice)};
  c.vol5m = c.buyVol + c.sellVol; c.ageH = c.created ? +((Date.now() - c.created) / 3.6e6).toFixed(1) : null;
  const b = [];
  if (ours.has(c.mint)) b.push('already ours');
  if (a.mintAuthorityDisabled !== true) b.push('mint not off');
  if (a.freezeAuthorityDisabled !== true) b.push('freeze not off');
  if (a.isSus) b.push('flagged suspicious');
  if (!((c.liq ?? 0) >= R.minLiq)) b.push('liquidity under $10K');
  if (!((c.mcap ?? 0) >= R.minMc)) b.push('MC under $30K'); else if (c.mcap > R.maxMc) b.push('MC over $20M');
  if (!((c.holders ?? 0) >= R.minHolders)) b.push('under 100 holders');
  if (c.top10 != null && c.top10 > R.maxTop10) b.push('top holders over 50%');
  if (!((c.ch5m ?? 0) >= R.ch5m)) b.push('not up 5% in 5 min');
  if (!(c.vol5m >= R.minVol5m)) b.push('under $5K traded in 5 min');
  if (!(c.buyVol >= R.buyRatio * Math.max(1, c.sellVol))) b.push('buyers not ahead');
  c.blocks = b;
  c.score = Math.round(40 * Math.min(1, (c.ch5m || 0) / 30) + 30 * Math.min(1, (c.buyVol / Math.max(1, c.sellVol) - 1) / 2) + 30 * Math.min(1, c.vol5m / Math.max(1, c.liq || 1)));
  return c;
}
let picks = [];
async function scan() {
  const all = {};
  for (const l of LISTS) { const r = await get(`${J}/tokens/v2/${l}${l === 'recent' ? '' : '?limit=100'}`); listOk[l] = Array.isArray(r) ? r.length : 'fail';
    for (const t of Array.isArray(r) ? r : []) if (t?.id && !all[t.id]) all[t.id] = {t, src: l}; }
  const cs = Object.values(all).map(({t, src}) => ({...check(t), src}));
  for (const c of cs) { seen[c.mint] ||= {symbol: c.symbol, src: c.src}; for (const b of c.blocks) why[b] = (why[b] || 0) + 1; if (!c.blocks.length) seen[c.mint].passed = (seen[c.mint].passed || 0) + 1; }
  picks = cs.filter(c => !c.blocks.length).sort((a, b) => b.score - a.score).slice(0, 5);
  say(`scan ${cs.length} coins: ${picks.length ? 'TOP 5 ' + picks.map(p => `${p.symbol} ${K(p.mcap)} 5m+${p.ch5m?.toFixed(0)}% buy/sell ${(p.buyVol / Math.max(1, p.sellVol)).toFixed(1)}x age ${p.ageH ?? '?'}h ${p.organic}`).join(' | ') : 'none pass'}`);
}
async function prices(ids) {
  const out = {}; for (let i = 0; i < ids.length; i += 50) { const j = await get(`${J}/price/v3?ids=${ids.slice(i, i + 50).join(',')}`); for (const [m, v] of Object.entries(j || {})) if (v?.usdPrice > 0) out[m] = v.usdPrice; }
  return out;
}
const open = {}, closed = [], last = {};
function close(p, price, why, t) {
  const g = (price / p.entry - 1) * 100;
  const pct = p.half ? (p.halfPct + g) / 2 - R.cost : g - R.cost;
  const c = {s: p.symbol, mc: K(p.mcap), src: p.src, organic: p.organic, ageH: p.ageH, pct: +pct.toFixed(1), usd: +(R.size * pct / 100).toFixed(2),
    best: +((p.peak / p.entry - 1) * 100).toFixed(1), worst: +((p.low / p.entry - 1) * 100).toFixed(1), min: Math.round((t - p.at) / 60e3), at10: p.at10, why};
  closed.push(c); last[p.mint] = t; delete open[p.mint];
  say(`PAPER SELL ${c.s}: ${c.pct}% ($${c.usd}) after ${c.min} min, best +${c.best}%, worst ${c.worst}% - ${why}`);
}
function step(px, t) {
  for (const p of Object.values(open)) {
    const price = px[p.mint]; if (!(price > 0)) { if (t - p.seenAt > 10 * 60e3) close(p, p.lastPx, 'no price for 10 min (counted at last price)', t); continue; }
    p.lastPx = price; p.seenAt = t; p.peak = Math.max(p.peak, price); p.low = Math.min(p.low, price);
    const g = (price / p.entry - 1) * 100, pk = (p.peak / p.entry - 1) * 100;
    if (p.at10 == null && t - p.at >= 10 * 60e3) p.at10 = +g.toFixed(1);
    if (!p.half && g >= R.halfAt) { p.half = true; p.halfPct = g; say(`PAPER SELL HALF ${p.symbol} at +${g.toFixed(0)}%`); }
    let floor = p.entry * (1 - R.stop / 100), lbl = `stop −${R.stop}%`;
    const up = (x, l) => { if (x > floor) { floor = x; lbl = l; } };
    if (pk >= R.beAt) up(p.entry * (1 + R.be / 100), 'break-even after +15%');
    if (pk >= R.trailFrom) up(p.peak * (1 - R.trail / 100), `25% trail from the +${pk.toFixed(0)}% peak`);
    if (price <= floor) close(p, price, lbl, t);
  }
  for (const k of picks) {
    if (Object.keys(open).length >= R.maxOpen) break;
    if (open[k.mint] || (last[k.mint] && t - last[k.mint] < R.reentryMin * 60e3)) continue;
    const price = px[k.mint]; if (!(price > 0)) continue;
    if (k.px > 0 && price < k.px * 0.97) continue; // already fading since the list
    open[k.mint] = {mint: k.mint, symbol: k.symbol, at: t, seenAt: t, entry: price, peak: price, low: price, lastPx: price, mcap: k.mcap, src: k.src, organic: k.organic, ageH: k.ageH};
    say(`PAPER BUY ${k.symbol} at ${K(k.mcap)} MC (5m +${k.ch5m?.toFixed(0)}%, buyers ${(k.buyVol / Math.max(1, k.sellVol)).toFixed(1)}x, liq ${K(k.liq)}, ${k.holders} holders, age ${k.ageH ?? '?'}h, ${k.organic}, from ${k.src})`);
  }
}
await loadOurs(); say(`skipping ${ours.size} coins our bots already watch or hold`);
let i = 0;
while (Date.now() < END) {
  if (i++ % 4 === 0) { await scan(); if (i < 5) say('lists ' + JSON.stringify(listOk)); }
  const px = await prices([...new Set([...picks.map(p => p.mint), ...Object.keys(open)])]);
  step(px, Date.now());
  await sleep(15e3);
}
const px = await prices(Object.keys(open));
const openNow = Object.values(open).map(p => { const pr = px[p.mint] || p.lastPx, g = (pr / p.entry - 1) * 100, pct = p.half ? (p.halfPct + g) / 2 - R.cost : g - R.cost;
  return {s: p.symbol, mc: K(p.mcap), pct: +pct.toFixed(1), usd: +(R.size * pct / 100).toFixed(2), best: +((p.peak / p.entry - 1) * 100).toFixed(1), min: Math.round((Date.now() - p.at) / 60e3)}; });
const w = closed.filter(c => c.pct > 0);
console.log('SUMMARY', JSON.stringify({closed: closed.length, wins: w.length, usd: +closed.reduce((a, c) => a + c.usd, 0).toFixed(2), openUsd: +openNow.reduce((a, c) => a + c.usd, 0).toFixed(2),
  hit100: closed.filter(c => c.best >= 100).length, stopped: closed.filter(c => /^stop/.test(c.why)).length}));
console.log('OPEN', JSON.stringify(openNow));
console.log('CLOSED', JSON.stringify(closed));
console.log('BLOCKS', JSON.stringify(Object.entries(why).sort((a, b) => b[1] - a[1])));
console.log('LISTS', JSON.stringify(listOk), 'SEEN', Object.keys(seen).length, 'PASSED', Object.values(seen).filter(x => x.passed).map(x => x.symbol).join(','));
