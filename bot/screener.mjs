// Coin screener for the dashboard. Read-only public data: no wallet, no trades.
// Writes screener.json: trending, high-volume and newer Solana coins, safety checks, 5m/1h/1d sparklines, and pattern flags.
import fs from 'node:fs';
const JUP = 'https://lite-api.jup.ag', GT = 'https://api.geckoterminal.com/api/v2';
const OUT = process.argv[2] || 'screener.json';
// Owner (Dec 3, 2:00 PM CT): "open this to more tickers". Was 50 coins from 7 Jupiter lists; now 150 coins from 15 lists
// (trending / most traded / organic at 5m, 1h, 6h, 24h, newest, and Jupiter's verified list). Only coins with the bots'
// own $40K liquidity minimum take a slot, so slots aren't spent on coins no bot could buy.
// Owner (Dec 6 10:14 PM CT): "I want our bot to be able to look at all coins". Was 250 screened per run (the rest took ~5 h
// to rotate through); now every coin from the 14 lists that has the bots' $40K liquidity minimum is safety-checked every run
// (~600). Same safety checks, same live buy rules; only how many coins get checked changed.
const N = Number(process.env.MAX_COINS || 900), NEW_SLOTS = 25, MIN_LIQ = 40000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, {headers: {accept: 'application/json'}}); if (r.status === 429) { await sleep(7000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); }
    catch (e) { if (i === tries - 1) throw e; await sleep(1500); }
  }
  throw new Error('rate limited');
}
const poolCache = fs.existsSync('pool-cache.json') ? JSON.parse(fs.readFileSync('pool-cache.json', 'utf8')) : {};
const twinCache = fs.existsSync('twin-cache.json') ? JSON.parse(fs.readFileSync('twin-cache.json', 'utf8')) : {};

// 1. candidates
const pool = new Map(), OLD_LISTS = new Set(['toptrending/1h', 'toptrending/6h', 'toptrending/24h', 'toptraded/1h', 'toptraded/24h', 'toporganicscore/1h', 'recent']), oldIds = new Set();
const LISTS = [...OLD_LISTS, 'toptrending/5m', 'toptraded/5m', 'toptraded/6h', 'toporganicscore/5m', 'toporganicscore/6h', 'toporganicscore/24h', 'tag?query=verified'];
const listN = {};
for (const l of LISTS) {
  try {
    const url = l.startsWith('tag') ? `${JUP}/tokens/v2/${l}` : `${JUP}/tokens/v2/${l}?limit=100`;
    const got = await j(url); listN[l] = got.length;
    for (const t of got) { if (!pool.has(t.id) || OLD_LISTS.has(l)) pool.set(t.id, t); if (OLD_LISTS.has(l)) oldIds.add(t.id); }
  } catch (e) { console.log('list fail', l, e.message); }
}
console.log('lists', JSON.stringify(listN), 'unique coins', pool.size);
const STABLE = /^(USDC|USDT|SOL|WSOL|JUP|JITOSOL|MSOL|BSOL|USDS|PYUSD|WBTC|CBBTC|ETH|WETH|JLP|INF|USD1|EURC|USDG|USDE|FDUSD|BUSD|DAI|PAXG|XAUT)$/i;
const vol = t => (t.stats24h?.buyVolume || 0) + (t.stats24h?.sellVolume || 0);
const ageH = t => (Date.now() - Date.parse(t.firstPool?.createdAt || t.createdAt || 0)) / 36e5;
const all = [...pool.values()].filter(t => !STABLE.test(t.symbol || '') && (t.liquidity || 0) >= MIN_LIQ);
const byVol = [...all].sort((a, b) => vol(b) - vol(a));
const newest = byVol.filter(t => ageH(t) < 72).slice(0, NEW_SLOTS);
// Fair screening rotation (ChatGPT 11:00 PM #21-22): only the top 250 by volume were ever screened, so ~400 of the ~644
// liquidity-qualified coins never reached the screen. Now: the 25 newest + the top 175 by volume every run, plus a ROTATING
// slice of the rest (the slice moves every run, 30 min), so every liquidity-qualified coin is screened within a few hours.
const TOP = N - NEW_SLOTS - 50, rest = byVol.slice(TOP), slot = Math.floor(Date.now() / (30 * 60e3)), RS = 50;
const rot = rest.length ? Array.from({length: Math.min(RS, rest.length)}, (_, i) => rest[(slot * RS + i) % rest.length]) : [];
const picked = [...new Map([...newest, ...byVol.slice(0, TOP), ...rot].map(t => [t.id, t])).values()].slice(0, N);
console.log('screening', picked.length, 'of', all.length, 'liquidity-qualified: top', TOP, '+ newest', newest.length, '+ rotating slice', rot.length, 'of', rest.length, '(full cycle ~' + Math.ceil(rest.length / RS / 2) + ' h)');
// The bots' "down market" reading (share of top coins rising this hour) keeps using the SAME 50 coins it always did
// (old lists, $5K liquidity, 12 newest + top volume), so widening the screener doesn't change that rule.
const oldAll = [...pool.values()].filter(t => oldIds.has(t.id) && !STABLE.test(t.symbol || '') && (t.liquidity || 0) >= 5000).sort((a, b) => vol(b) - vol(a));
const breadthIds = new Set([...new Map([...oldAll.filter(t => ageH(t) < 72).slice(0, 12), ...oldAll].map(t => [t.id, t])).values()].slice(0, 50).map(t => t.id));
for (const t of oldAll) if (breadthIds.has(t.id) && !picked.find(x => x.id === t.id)) picked.push(t); // a breadth coin under $40K still gets a row
// mkt-v2 (owner Dec 5 8:04 AM CT "is it tracking the correct coins"): the old 50 held ~14 coins that never move like
// memecoins (stablecoins at 0%, tokenized stocks like NVDAx/SPYx, staked/wrapped tokens) and ~11 coins under $1M. v2 =
// every screened token worth $1M+ that is not a stablecoin, stock or staked/wrapped token. Marked breadth2; the bots
// read it only once the owner approves (MKT_V2).
const NOT_MEME = t => STABLE.test(t.symbol || '') || /usd|dollar|stable|xstock|tokenized|staked|wrapped|bridged/i.test((t.symbol || '') + ' ' + (t.name || '')) || /^[A-Z]{2,5}x$/.test(t.symbol || '');

// 2. safety (marked, not dropped)
function safety(t, twins) {
  const f = [], a = ageH(t);
  if ((t.liquidity || 0) < 50000) f.push('Liquidity under $50K');
  if ((t.holderCount || 0) < 1000) f.push('Under 1,000 holders');
  // noage-v1 (owner Dec 10 9:53 PM CT "just remove that limit"): no age fail any more (was: under 1 day old). // age1d (owner Dec 10 3:02 PM CT "should only be for one day ... by three days the momentum is gone"): was 3 days
  if ((t.audit?.topHoldersPercentage ?? 100) > 35) f.push('Top 10 wallets hold over 35%');
  if (!t.audit?.mintAuthorityDisabled) f.push('Mint still on (more coins can be printed)');
  if (!t.audit?.freezeAuthorityDisabled) f.push('Freeze still on (your coins can be frozen)');
  if (String(t.organicScoreLabel || '').toLowerCase() === 'low') f.push('Mostly bot trading');
  if (twins) f.push('Copycat: a bigger coin uses the same ticker');
  if (twins === null) f.push('Copycat check not done yet');
  return f;
}

// 3. patterns on 1-hour bars
// Cup = W bars: rounded dip 12-50% deep, right side back within 8% of the left rim, edges not as low as the bottom.
// Handle = the last H bars after the cup: a 2%-to-a-third-of-depth pullback that stays in the upper half of the cup.
function cupFits(c, end, W, H) {
  const hs = end - H, cs = hs - W; if (cs < 0) return null;
  const cupC = c.slice(cs, hs), hand = c.slice(hs, end), third = Math.floor(W / 3);
  const left = Math.max(...cupC.slice(0, third).map(x => x.h)), bottom = Math.min(...cupC.slice(third, 2 * third).map(x => x.l)), right = Math.max(...cupC.slice(2 * third).map(x => x.h));
  const depth = (left - bottom) / left;
  if (depth < 0.12 || depth > 0.5 || right < left * 0.92) return null;
  if (Math.min(...cupC.slice(0, third).map(x => x.l)) < bottom * 1.03 || Math.min(...cupC.slice(2 * third).map(x => x.l)) < bottom * 1.03) return null;
  const hHigh = Math.max(...hand.map(x => x.h)), hLow = Math.min(...hand.map(x => x.l)), pull = (hHigh - hLow) / hHigh;
  if (pull < 0.02 || pull > depth / 3 || hLow < bottom + (left - bottom) / 2) return null;
  return {left, hHigh, vAvg: hand.reduce((s, x) => s + (x.v || 0), 0) / H};
}
function patterns(h) {
  let best = null, breakout = false;
  for (const W of [24, 48]) for (let H = 2; H <= 24; H++) {
    // forming: cup + handle up to now, not broken out yet
    const f = cupFits(h, h.length, W, H);
    if (f && h.at(-1).c <= f.hHigh && (!best || H > best)) best = H;
    // breakout on the latest bar
    const b = cupFits(h, h.length - 1, W, H), last = h.at(-1);
    if (b && last.c > b.hHigh && last.c > b.left && (last.v || 0) > 1.5 * b.vAvg && b.vAvg > 0) breakout = true;
  }
  return {forming: best, breakout};
}

// Charts are slow (GeckoTerminal rate limits), so they are cached between runs and refreshed oldest-first within a time budget.
const chartCache = fs.existsSync('chart-cache.json') ? JSON.parse(fs.readFileSync('chart-cache.json', 'utf8')) : {};
const BUDGET = Number(process.env.CHART_BUDGET_SEC || 420) * 1000, T0 = Date.now();
const coins = [];
const save = () => {
  for (const r of coins) { const ch = chartCache[r.mint]; if (ch) { Object.assign(r, {spark5m: ch.spark5m, spark1h: ch.spark1h, spark1d: ch.spark1d, flags: ch.flags, handleMinutes: ch.handleMinutes, cupBreakout: ch.cupBreakout, chartAgeMin: Math.round((Date.now() - ch.at) / 6e4)}); } }
  fs.writeFileSync('pool-cache.json', JSON.stringify(poolCache)); fs.writeFileSync('twin-cache.json', JSON.stringify(twinCache)); fs.writeFileSync('chart-cache.json', JSON.stringify(chartCache));
  // Tiered discovery (master assignment #4): how many coins reach each level, and why the rest stop.
  const nonStable = [...pool.values()].filter(t => !STABLE.test(t.symbol || '')), why = {};
  for (const t of nonStable) if ((t.liquidity || 0) < MIN_LIQ) why['Liquidity under $40K'] = (why['Liquidity under $40K'] || 0) + 1;
  for (const r of coins) for (const m of r.safeFails) why[m] = (why[m] || 0) + 1;
  const tiers = {rotation: {top: TOP, newest: newest.length, rotating: rot.length, restPool: rest.length, cycleHours: Math.ceil(rest.length / RS / 2)}, broad: pool.size, notStablecoin: nonStable.length, liquidityOk: all.length, listed: coins.length, passSafety: coins.filter(r => r.safe).length,
    autoCandidates: coins.filter(r => r.safe && !r.isNew && r.holders >= 2000 && r.liq >= 50000 && (r.top10Pct ?? 100) <= 35).length};
  fs.writeFileSync(OUT, JSON.stringify({updated: Date.now(), lists: LISTS.length, scanned: pool.size, eligible: all.length, tiers, rejectReasons: why, note: 'Read-only screener. breadth = one of the 50 coins the down-market rule reads. Safety checks are marked in safeFails; flags come from 5m and 1h candles (chartAgeMin = minutes since the chart was refreshed).', coins}, null, 1));
};
// phase 1: every coin's numbers and rug checks (fast, Jupiter only)
for (const t of picked) {
  const row = {mint: t.id, symbol: t.symbol, name: t.name, ageHours: Math.round(ageH(t)), mcap: Math.round(t.mcap || 0), liq: Math.round(t.liquidity || 0), holders: t.holderCount || 0,
    top10Pct: t.audit?.topHoldersPercentage != null ? +t.audit.topHoldersPercentage.toFixed(1) : null, vol24h: Math.round(vol(t)),
    ch5m: +(t.stats5m?.priceChange ?? 0).toFixed(1), ch1h: +(t.stats1h?.priceChange ?? 0).toFixed(1), ch24h: +(t.stats24h?.priceChange ?? 0).toFixed(1),
    isNew: ageH(t) < 72, breadth: breadthIds.has(t.id), breadth2: (t.mcap || 0) >= 1e6 && !NOT_MEME(t), safe: false, safeFails: [], flags: {uptrend1h: false, cupHandle: false, longHandle: false, volumeSpike: false}, handleMinutes: null, spark5m: [], spark1h: [], spark1d: [], chartAgeMin: null};
  let twins = false;
  // copycat check, cached 6 h per coin (3x more coins now; keeps Jupiter calls about where they were)
  const tc = twinCache[t.id];
  if (safety(t, false).length) twins = false; // already fails another safety check: the copycat search can't change that (saves Jupiter calls for ~600 coins)
  else if (tc && Date.now() - tc.at < 6 * 3.6e6) twins = tc.twins;
  else if (Date.now() - T0 > 4 * 60e3) twins = null; // out of time this run: unchecked counts as NOT safe, checked next run
  else try { twins = !!(await j(`${JUP}/tokens/v2/search?query=${encodeURIComponent(t.symbol)}`)).find(o => o.id !== t.id && String(o.symbol).toUpperCase() === String(t.symbol).toUpperCase() && ((o.liquidity || 0) > (t.liquidity || 0) || (o.isVerified && !t.isVerified))); twinCache[t.id] = {at: Date.now(), twins}; } catch (e) {}
  row.safeFails = safety(t, twins); row.safe = row.safeFails.length === 0;
  coins.push(row);
}
save();
console.log('listed', coins.length);
// phase 2: refresh charts, oldest first, until the time budget runs out
const order = [...coins].sort((a, b) => (chartCache[a.mint]?.at || 0) - (chartCache[b.mint]?.at || 0));
for (const row of order) {
  if (Date.now() - T0 > BUDGET) break;
  try {
    let addr = poolCache[row.mint];
    if (!addr) { const p = await j(`${GT}/networks/solana/tokens/${row.mint}/pools?page=1`); addr = p.data?.[0]?.attributes?.address; if (addr) poolCache[row.mint] = addr; await sleep(2100); }
    if (!addr) continue;
    const get = async (tf, agg, lim) => { const d = await j(`${GT}/networks/solana/pools/${addr}/ohlcv/${tf}?aggregate=${agg}&limit=${lim}&currency=usd&token=base`); await sleep(2100); return (d.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c, v]) => ({t, o, h, l, c, v})).sort((a, b) => a.t - b.t); };
    const m5 = await get('minute', 5, 48), h1 = await get('hour', 1, 336);
    const d1 = []; for (let k = h1.length - 1; k >= 0 && d1.length < 14; k -= 24) d1.unshift(h1[k]); // daily closes from hourly bars
    const ch = {at: Date.now(), spark5m: m5.slice(-24).map(x => x.c), spark1h: h1.slice(-24).map(x => x.c), spark1d: d1.map(x => x.c), flags: {uptrend1h: false, cupHandle: false, longHandle: false, volumeSpike: false}, handleMinutes: null, cupBreakout: false};
    if (m5.length > 13) { const last = m5.at(-1), avg = m5.slice(-13, -1).reduce((s, x) => s + (x.v || 0), 0) / 12; ch.flags.volumeSpike = avg > 0 && (last.v || 0) > 3 * avg; }
    if (h1.length >= 24) {
      const cl = h1.map(x => x.c), sma = k => cl.slice(-k).reduce((s, v) => s + v, 0) / k, smaPrev = cl.slice(-18, -6).reduce((s, v) => s + v, 0) / 12;
      ch.flags.uptrend1h = cl.at(-1) > sma(12) && sma(12) > smaPrev;
      const p = patterns(h1);
      ch.flags.cupHandle = !!(p.forming || p.breakout);
      if (p.forming) { ch.handleMinutes = p.forming * 60; ch.flags.longHandle = p.forming >= 6; }
      ch.cupBreakout = p.breakout;
    }
    chartCache[row.mint] = ch; save();
    console.log(row.symbol, row.safe ? 'safe' : 'flagged', JSON.stringify(ch.flags));
  } catch (e) { row.dataError = e.message; }
}
save();
