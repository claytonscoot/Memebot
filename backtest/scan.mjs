// Scan trending Solana coins, keep the safer ones, and backtest the dip-buy rules on each.
// Read-only: public price data only. No wallet, no trades.
import fs from 'node:fs';
const JUP = 'https://lite-api.jup.ag', GT = 'https://api.geckoterminal.com/api/v2';
const OUT = process.argv[2] || 'scan.json';
const MAX_COINS = Number(process.env.MAX_COINS || 25);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {headers: {accept: 'application/json'}});
      if (r.status === 429) { await sleep(8000); continue; }
      if (!r.ok) throw new Error(r.status + ' ' + url);
      return await r.json();
    } catch (e) { if (i === tries - 1) throw e; await sleep(2000); }
  }
  throw new Error('rate limited');
}
const out = {at: new Date().toISOString(), skipped: {}, coins: []};
const skip = r => out.skipped[r] = (out.skipped[r] || 0) + 1;

// 1. candidates: trending / organic over 24h and 6h
const lists = ['toptrending/24h', 'toporganicscore/24h', 'toptraded/24h', 'toptrending/6h'];
const pool = new Map();
for (const l of lists) { try { for (const t of await j(`${JUP}/tokens/v2/${l}?limit=100`)) pool.set(t.id, t); } catch (e) { out['err_' + l] = e.message; } }
out.scanned = pool.size;
const STABLE = /^(USDC|USDT|SOL|WSOL|JUP|JITOSOL|MSOL|BSOL|USDS|PYUSD|WBTC|CBBTC|ETH|WETH|JLP|INF)$/i;
const now = Date.now();
const safe = [];
for (const t of pool.values()) {
  const age = (now - Date.parse(t.firstPool?.createdAt || t.createdAt || 0)) / 864e5;
  if (STABLE.test(t.symbol || '')) { skip('Not a memecoin'); continue; }
  if ((t.liquidity || 0) < 50000) { skip('Liquidity under $50K'); continue; }
  if ((t.holderCount || 0) < 1000) { skip('Under 1,000 holders'); continue; }
  if (!(age >= 3)) { skip('Under 3 days old'); continue; }
  if (age > 120) { skip('Older than 4 months (not a fresh memecoin)'); continue; }
  if ((t.audit?.topHoldersPercentage ?? 100) > 35) { skip('Top 10 wallets hold over 35%'); continue; }
  if (!(t.audit?.mintAuthorityDisabled && t.audit?.freezeAuthorityDisabled)) { skip('Mint or freeze still on'); continue; }
  if (String(t.organicScoreLabel || '').toLowerCase() === 'low') { skip('Mostly bot trading'); continue; }
  if ((t.mcap || 0) > 50e6) { skip('Over $50M market cap'); continue; }
  safe.push({mint: t.id, symbol: t.symbol, name: t.name, mcap: t.mcap, price: t.usdPrice, liq: t.liquidity, holders: t.holderCount, top10: t.audit?.topHoldersPercentage, ageDays: +age.toFixed(1), verified: !!t.isVerified, organic: t.organicScoreLabel});
}
// copycat check: another token with the same ticker that is bigger or older
const picked = [];
for (const c of safe.sort((a, b) => b.liq - a.liq)) {
  if (picked.length >= MAX_COINS) break;
  try {
    const twins = (await j(`${JUP}/tokens/v2/search?query=${encodeURIComponent(c.symbol)}`)).filter(o => o.id !== c.mint && String(o.symbol).toUpperCase() === String(c.symbol).toUpperCase());
    const bigger = twins.find(o => (o.liquidity || 0) > c.liq || o.isVerified && !c.verified);
    c.sameTicker = twins.length;
    if (bigger) { skip('Copycat of a bigger coin with the same ticker'); continue; }
  } catch (e) {}
  picked.push(c);
  await sleep(300);
}
out.safeCount = safe.length;
console.log('scanned', out.scanned, 'safe', safe.length, 'testing', picked.length, JSON.stringify(out.skipped));
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));

// 2. backtest each
const SIZE = 20, SIDE = 0.005, NET = 0.02, STOP_SLIP = 0.03, DAY = 288;
const RULES = [];
for (const dip of [0.3, 0.4, 0.5, 0.6]) for (const tp of [0.3, 0.5]) for (const sl of [0.2, 0.3]) RULES.push({dip, tp, sl});
const label = r => `buy ${r.dip * 100}% below 24h high, sell +${r.tp * 100}%, stop -${r.sl * 100}%`;
function run(cands, rule, from = DAY) {
  let pos = null, wait = 0, pnl = 0, n = 0, wins = 0;
  for (let i = from; i < cands.length; i++) {
    const c = cands[i];
    if (!pos) {
      if (c.t < wait) continue;
      let hi = 0; for (let k = i - DAY; k < i; k++) hi = Math.max(hi, cands[k].h);
      const lim = hi * (1 - rule.dip);
      if (c.l <= lim) pos = {entry: Math.min(lim, c.o)};
      continue;
    }
    const tp = pos.entry * (1 + rule.tp), sl = pos.entry * (1 - rule.sl);
    let exit = 0;
    if (c.l <= sl) exit = Math.min(sl, c.o) * (1 - STOP_SLIP);
    else if (c.h >= tp) exit = Math.max(tp, c.o);
    if (exit) { const p = SIZE * (1 - SIDE) / pos.entry * exit * (1 - SIDE) - SIZE - 2 * NET; pnl += p; n++; if (p > 0) wins++; pos = null; wait = c.t + 3.6e6; }
  }
  if (pos) pnl += SIZE * (1 - SIDE) / pos.entry * cands.at(-1).c * (1 - SIDE) - SIZE - 2 * NET;
  return {pnl: +pnl.toFixed(2), trades: n, wins, open: !!pos};
}
for (const c of picked) {
  try {
    const p = await j(`${GT}/networks/solana/tokens/${c.mint}/pools?page=1`);
    const addr = p.data?.[0]?.attributes?.address; if (!addr) { skip('No price history'); continue; }
    await sleep(2200);
    let raw = [], before = null;
    for (let page = 0; page < 3; page++) {
      const d = await j(`${GT}/networks/solana/pools/${addr}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base` + (before ? `&before_timestamp=${before}` : ''));
      const list = d.data?.attributes?.ohlcv_list || []; if (!list.length) break;
      raw.push(...list); before = list.at(-1)[0];
      await sleep(2200);
      if (list.length < 1000) break;
    }
    const cands = [...new Map(raw.map(x => [x[0], x])).values()].sort((a, b) => a[0] - b[0]).map(([t, o, h, l, cl]) => ({t: t * 1000, o, h, l, c: cl}));
    if (cands.length < DAY * 3) { skip('Under 3 days of price history'); continue; }
    const half = Math.floor(cands.length / 2);
    const first = cands.slice(0, half);
    // pick the best rule on the first half only, then grade it on the second half (it never saw that data)
    const scored = RULES.map(r => ({r, a: run(first, r)})).sort((x, y) => y.a.pnl - x.a.pnl);
    const best = scored[0].r;
    const test = run(cands, best, half);
    const fixed = run(cands, {dip: 0.6, tp: 0.5, sl: 0.2}); // the Steady rule, unchanged
    const allRules = RULES.map(r => ({rule: label(r), ...run(cands, r)})).sort((x, y) => y.pnl - x.pnl);
    c.days = +(cands.length / DAY).toFixed(1);
    let dailyRange = []; for (let i = 0; i + DAY <= cands.length; i += DAY) { const s = cands.slice(i, i + DAY); dailyRange.push(Math.max(...s.map(x => x.h)) / Math.min(...s.map(x => x.l)) - 1); }
    c.avgDailyRangePct = Math.round(100 * dailyRange.reduce((a, b) => a + b, 0) / dailyRange.length);
    c.changePct = Math.round(100 * (cands.at(-1).c / cands[0].o - 1));
    c.pickedRule = label(best); c.trainPnl = scored[0].a.pnl; c.testPnl = test.pnl; c.testTrades = test.trades; c.testWins = test.wins;
    c.steadyRule = fixed; c.bestAll = allRules[0]; c.worstAll = allRules.at(-1);
    c.rulesPositive = allRules.filter(x => x.pnl > 0).length + '/' + allRules.length;
    out.coins.push(c);
    console.log('done', c.symbol, c.testPnl);
    fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  } catch (e) { skip('Price data error'); out.lastErr = e.message; }
}
out.coins.sort((a, b) => b.testPnl - a.testPnl);
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
console.log(out.coins.map(c => [c.symbol, c.days, c.testPnl, c.steadyRule.pnl, c.rulesPositive].join(' ')).join('\n'));
