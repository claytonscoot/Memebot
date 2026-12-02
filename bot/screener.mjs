// Coin screener for the dashboard. Read-only public data: no wallet, no trades.
// Writes screener.json: trending, high-volume and newer Solana coins, safety checks, 5m/1h/1d sparklines, and pattern flags.
import fs from 'node:fs';
const JUP = 'https://lite-api.jup.ag', GT = 'https://api.geckoterminal.com/api/v2';
const OUT = process.argv[2] || 'screener.json';
const N = Number(process.env.MAX_COINS || 50), NEW_SLOTS = 12;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, {headers: {accept: 'application/json'}}); if (r.status === 429) { await sleep(7000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); }
    catch (e) { if (i === tries - 1) throw e; await sleep(1500); }
  }
  throw new Error('rate limited');
}
const poolCache = fs.existsSync('pool-cache.json') ? JSON.parse(fs.readFileSync('pool-cache.json', 'utf8')) : {};

// 1. candidates
const pool = new Map();
for (const l of ['toptrending/1h', 'toptrending/6h', 'toptrending/24h', 'toptraded/1h', 'toptraded/24h', 'toporganicscore/1h', 'recent']) {
  try { for (const t of await j(`${JUP}/tokens/v2/${l}?limit=100`)) pool.set(t.id, t); } catch (e) { console.log('list fail', l, e.message); }
}
const STABLE = /^(USDC|USDT|SOL|WSOL|JUP|JITOSOL|MSOL|BSOL|USDS|PYUSD|WBTC|CBBTC|ETH|WETH|JLP|INF|USD1|EURC|USDG|USDE|FDUSD|BUSD|DAI|PAXG|XAUT)$/i;
const vol = t => (t.stats24h?.buyVolume || 0) + (t.stats24h?.sellVolume || 0);
const ageH = t => (Date.now() - Date.parse(t.firstPool?.createdAt || t.createdAt || 0)) / 36e5;
const all = [...pool.values()].filter(t => !STABLE.test(t.symbol || '') && (t.liquidity || 0) >= 5000);
const byVol = [...all].sort((a, b) => vol(b) - vol(a));
const newest = byVol.filter(t => ageH(t) < 72).slice(0, NEW_SLOTS);
const picked = [...new Map([...newest, ...byVol].map(t => [t.id, t])).values()].slice(0, N);

// 2. safety (marked, not dropped)
function safety(t, twins) {
  const f = [], a = ageH(t);
  if ((t.liquidity || 0) < 50000) f.push('Liquidity under $50K');
  if ((t.holderCount || 0) < 1000) f.push('Under 1,000 holders');
  if (a < 72) f.push('Under 3 days old');
  if ((t.audit?.topHoldersPercentage ?? 100) > 35) f.push('Top 10 wallets hold over 35%');
  if (!t.audit?.mintAuthorityDisabled) f.push('Mint still on (more coins can be printed)');
  if (!t.audit?.freezeAuthorityDisabled) f.push('Freeze still on (your coins can be frozen)');
  if (String(t.organicScoreLabel || '').toLowerCase() === 'low') f.push('Mostly bot trading');
  if (twins) f.push('Copycat: a bigger coin uses the same ticker');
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
  fs.writeFileSync('pool-cache.json', JSON.stringify(poolCache)); fs.writeFileSync('chart-cache.json', JSON.stringify(chartCache));
  fs.writeFileSync(OUT, JSON.stringify({updated: Date.now(), note: 'Read-only screener. Safety checks are marked in safeFails; flags come from 5m and 1h candles (chartAgeMin = minutes since the chart was refreshed).', coins}, null, 1));
};
// phase 1: every coin's numbers and rug checks (fast, Jupiter only)
for (const t of picked) {
  const row = {mint: t.id, symbol: t.symbol, name: t.name, ageHours: Math.round(ageH(t)), mcap: Math.round(t.mcap || 0), liq: Math.round(t.liquidity || 0), holders: t.holderCount || 0,
    top10Pct: t.audit?.topHoldersPercentage != null ? +t.audit.topHoldersPercentage.toFixed(1) : null, vol24h: Math.round(vol(t)),
    ch5m: +(t.stats5m?.priceChange ?? 0).toFixed(1), ch1h: +(t.stats1h?.priceChange ?? 0).toFixed(1), ch24h: +(t.stats24h?.priceChange ?? 0).toFixed(1),
    isNew: ageH(t) < 72, safe: false, safeFails: [], flags: {uptrend1h: false, cupHandle: false, longHandle: false, volumeSpike: false}, handleMinutes: null, spark5m: [], spark1h: [], spark1d: [], chartAgeMin: null};
  let twins = false;
  try { twins = !!(await j(`${JUP}/tokens/v2/search?query=${encodeURIComponent(t.symbol)}`)).find(o => o.id !== t.id && String(o.symbol).toUpperCase() === String(t.symbol).toUpperCase() && ((o.liquidity || 0) > (t.liquidity || 0) || (o.isVerified && !t.isVerified))); } catch (e) {}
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
