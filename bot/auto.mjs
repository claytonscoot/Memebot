// Auto-adder: picks screener coins that pass safety AND whose own dip rule made money in BOTH halves
// of a ~10-day backtest after all costs, and adds them to auto/coins.json for the real-money auto bots.
// Read-only market data here; the trading itself is done by bot/steady.mjs (one process per coin).
import fs from 'node:fs';
const GT = 'https://api.geckoterminal.com/api/v2';
const DIR = process.argv[2] || 'auto-data';
const MAX_CHECKS = Number(process.env.MAX_CHECKS || 4); // GeckoTerminal is slow (rate limits), so a few coins per run
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, {headers: {accept: 'application/json'}}); if (r.status === 429) { await sleep(8000); continue; } if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
    catch (e) { if (i === tries - 1) throw e; await sleep(2000); }
  }
  throw new Error('rate limited');
}
fs.mkdirSync(DIR, {recursive: true});
const load = (f, d) => { try { return JSON.parse(fs.readFileSync(DIR + '/' + f, 'utf8')); } catch (e) { return d; } };
const coins = load('coins.json', []);          // the auto-added coins (real money)
const checked = load('checked.json', {});      // mint -> {at, pass, why, rule}
const manual = fs.readdirSync('bot').filter(f => f.endsWith('-config.json')).map(f => { try { return JSON.parse(fs.readFileSync('bot/' + f, 'utf8')).contract; } catch (e) { return null; } });
const NEVER = new Set(['3L2oWkSGAiA7pG52cHw1aFfuGSxoiHRRfuSsEr1Vpump']); // known copycats

// ---- backtest one rule on 15-minute candles, $5 a trade, all costs ----
const SIDE = 0.0035, SWAP = 0.04, STOP_WORSE = 0.01, SIZE = 5;
let DAY = 96; // candles per day: 96 for 15-min, 288 for 5-min (young coins)
function backtest(c, r, extra = 0) {
  const trades = []; let pos = null, waitUntil = 0, rearm = 0;
  for (let i = DAY; i < c.length; i++) {
    const b = c[i];
    if (pos) {
      const stop = pos.entry * (1 - r.sl / 100), tp = pos.entry * (1 + r.tp / 100);
      let exit = null;
      if (b.l <= stop) exit = Math.min(stop, b.o) * (1 - STOP_WORSE), pos.why = 'stop';
      else if (b.h >= tp) exit = tp;
      if (exit) {
        const out = pos.qty * exit * (1 - SIDE - extra) - SWAP;
        trades.push({t: b.t, pnl: out - SIZE - SWAP});
        pos = null; continue;
      }
      continue;
    }
    if (b.t < waitUntil) continue;
    if (rearm) { if (b.c >= rearm) rearm = 0; else continue; }
    const hi = Math.max(...c.slice(i - DAY, i).map(x => x.h)), buyAt = hi * (1 - r.dip / 100);
    if (b.l <= buyAt) { const fill = Math.min(buyAt, b.o) * (1 + SIDE); pos = {entry: fill, qty: SIZE / fill}; }
  }
  return trades;
}
const RULES = [];
for (const dip of [20, 30, 40]) for (const tp of [30, 50]) for (const sl of [15, 25]) RULES.push({dip, tp, sl});
// Strict pass test (from the backtest thread): a lucky single rule isn't enough.
function evaluate(c) {
  const mid = c[Math.floor((c.length + DAY) / 2)].t, recent = c[Math.max(DAY, c.length - Math.min(3 * DAY, Math.floor((c.length - DAY) / 3)))].t; // last 3 days (or last third if history is short)
  const sum = xs => xs.reduce((p, x) => p + x.pnl, 0);
  const res = RULES.map(r => {
    const t = backtest(c, r), a = t.filter(x => x.t < mid), b = t.filter(x => x.t >= mid);
    const win = t.filter(x => x.pnl > 0).reduce((p, x) => p + x.pnl, 0), loss = -t.filter(x => x.pnl < 0).reduce((p, x) => p + x.pnl, 0);
    return {r, n1: a.length, n2: b.length, p1: sum(a), p2: sum(b), pf: loss ? win / loss : (win ? 99 : 0),
      pExtra: sum(backtest(c, r, 0.005)), pRecent: sum(t.filter(x => x.t >= recent))};
  });
  const both = res.filter(x => x.p1 > 0 && x.p2 > 0);
  const ok = both.filter(x => x.n1 >= 3 && x.n2 >= 3 && x.n1 + x.n2 >= 8 && x.pf >= 1.3 && x.pExtra > 0 && x.pRecent > 0);
  ok.sort((x, y) => Math.min(y.p1, y.p2) - Math.min(x.p1, x.p2));
  const robust = both.length >= 4;
  const why = !robust ? `only ${both.length} of ${RULES.length} dip rules made money in both halves (needs 4+)` : !ok.length ? 'no rule had 8+ trades, profit factor 1.3+, profit with extra fees, and profit in the last 3 days' : '';
  return {best: robust && ok.length ? ok[0] : null, passing: both.length, of: RULES.length, why};
}

// Coins under 10 days old use 5-minute candles (about 3.5 days), older ones 15-minute (about 10 days).
async function candles(pool, ageHours) {
  const agg = (ageHours ?? 999) < 240 ? 5 : 15; DAY = 1440 / agg;
  const d = await j(`${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=${agg}&limit=1000&currency=usd&token=base`); await sleep(2500);
  return (d.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, cl]) => ({t, o: +o, h: +h, l: +l, c: +cl})).sort((a, b) => a.t - b.t);
}
// ---- pick candidates from the screener ----
let scr;
try { scr = await j('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json?t=' + Date.now()); } catch (e) { console.log('No screener list yet: ' + e.message); process.exit(0); }
// coinmem-v1 (owner Dec 9 1:37 PM CT): a coin already on the hunt list (bounce-data) never gets a second, auto bot.
const hunt = (() => { const d = DIR.replace(/auto-data\/?$/, 'bounce-data'); try { return fs.readdirSync(d).filter(f => f.endsWith('-config.json')).map(f => { try { return JSON.parse(fs.readFileSync(`${d}/${f}`, 'utf8')).contract; } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; } })();
const have = new Set([...coins.map(x => x.mint), ...manual, ...hunt]);
const cands = (scr.coins || []).filter(x => x.safe && !x.isNew && (x.ageHours ?? 0) >= 72 && (x.holders ?? 0) >= 2000 && (x.liq ?? 0) >= 50000 && (x.top10Pct ?? 100) <= 35 && !have.has(x.mint) && !NEVER.has(x.mint)
  && !(checked[x.mint] && Date.now() - checked[x.mint].at < 12 * 3.6e6))
  .sort((a, b) => (b.vol24h || 0) - (a.vol24h || 0)).slice(0, MAX_CHECKS);
console.log(cands.length + ' coins to test');
// Brand-new coins (owner: "no limit, new coins are where the quick money is"): too new to backtest, so they get the
// WARREN-style pullback rule. Every safety check except age must pass: mint/freeze off, 1,000+ holders, $50K+ liquidity,
// top 10 under 35%, not mostly bot trading, no copycat. Plus the live rug guard on every buy.
const NEW_OK = f => f.every(m => /Under (3 days|1 day) old/.test(m));
const fresh = (scr.coins || []).filter(x => (x.isNew || (x.ageHours ?? 0) < 72) && !x.safe && NEW_OK(x.safeFails || []) && (x.liq ?? 0) >= 50000 && (x.top10Pct ?? 100) <= 35
  && !have.has(x.mint) && !NEVER.has(x.mint) && !(checked[x.mint] && Date.now() - checked[x.mint].at < 12 * 3.6e6));
for (const x of fresh) {
  checked[x.mint] = {at: Date.now(), pass: true, symbol: x.symbol, kind: 'new'};
  coins.push({mint: x.mint, symbol: x.symbol, name: x.name, pool: '', ageHours: x.ageHours, addedAt: Date.now(), kind: 'new',
    test: `Brand-new coin (${Math.round(x.ageHours ?? 0)} hours old): too new to backtest, so it uses the new-coin pullback rule. It passed every safety check (${x.holders} holders, $${Math.round((x.liq || 0) / 1000)}K liquidity, top 10 hold ${Math.round(x.top10Pct)}%, mint and freeze off, no copycat)`});
  console.log('ADDED NEW', x.symbol);
}
for (const x of cands) {
  try {
    const p = await j(`${GT}/networks/solana/tokens/${x.mint}/pools?page=1`); await sleep(2500);
    const pool = p.data?.[0]?.attributes?.address; if (!pool) throw new Error('no pool');
    const c = await candles(pool, x.ageHours);
    if (c.length < DAY * 2.5) { checked[x.mint] = {at: Date.now(), pass: false, why: 'not enough chart history (' + c.length + ' bars)'}; continue; }
    const ev = evaluate(c);
    if (!ev.best) { checked[x.mint] = {at: Date.now(), pass: false, why: ev.why, symbol: x.symbol}; console.log(x.symbol, 'fail:', ev.why); continue; }
    const r = ev.best.r;
    checked[x.mint] = {at: Date.now(), pass: true, symbol: x.symbol, rule: r, result: ev.best, passing: ev.passing};
    coins.push({mint: x.mint, symbol: x.symbol, name: x.name, pool, ageHours: x.ageHours, addedAt: Date.now(), rule: r,
      test: `${ev.passing} of ${ev.of} dip rules made money in both halves. Trading the steadiest one: +$${ev.best.p1.toFixed(2)} on ${ev.best.n1} trades, then +$${ev.best.p2.toFixed(2)} on ${ev.best.n2} ($5 a trade, all costs, ${(c.length / DAY).toFixed(1)} days)`});
    console.log('ADDED', x.symbol, JSON.stringify(r));
  } catch (e) { console.log(x.symbol, 'check failed:', e.message); }
}
// Demotion: drop a coin after 3 stop-outs in a row, or if its daily re-test fails (only when it isn't holding).
for (const x of [...coins]) {
  const key = x.mint.slice(0, 8);
  let S = null; try { S = JSON.parse(fs.readFileSync(`${DIR}/${key}.json`, 'utf8')); } catch (e) {}
  if (S?.pos) continue;
  const last3 = (S?.closed || []).slice(0, 3);
  let drop = last3.length === 3 && last3.every(t => /Stop/.test(t.why)) ? '3 stop-outs in a row' : null;
  if (!drop && x.kind !== 'new' && Date.now() - (x.testedAt || x.addedAt) > 24 * 3.6e6) {
    try {
      const c = await candles(x.pool, x.ageHours);
      const ev = evaluate(c); x.testedAt = Date.now();
      if (!ev.best) drop = 'daily re-test failed: ' + ev.why; else { x.rule = ev.best.r; }
    } catch (e) { console.log(x.symbol, 're-test failed:', e.message); }
  }
  if (drop) {
    coins.splice(coins.indexOf(x), 1);
    checked[x.mint] = {at: Date.now(), pass: false, symbol: x.symbol, why: 'Removed from real money: ' + drop};
    try { fs.unlinkSync(`${DIR}/${key}-config.json`); } catch (e) {}
    console.log('REMOVED', x.symbol, drop);
  }
}
fs.writeFileSync(DIR + '/coins.json', JSON.stringify(coins, null, 1));
fs.writeFileSync(DIR + '/checked.json', JSON.stringify(checked));
// one engine config per auto coin
for (const x of coins) {
  const key = x.mint.slice(0, 8);
  if (x.kind === 'new') {
    fs.writeFileSync(`${DIR}/${key}-config.json`, JSON.stringify({
      _note: `AUTO-ADDED NEW COIN ${new Date(x.addedAt).toISOString().slice(0, 16)} UTC. ${x.test}. Real money, $5 a buy.`,
      coinName: x.symbol, contract: x.mint, pool: '', auto: true, kind: 'new',
      budget: 5, buySize: 5, dipFromHighPct: 0, pullbackPct: 10, maxPullbackPct: 35, pullbackWindowMin: 60, bouncePct: 2,
      partialTpPct: 7, partialFrac: 0.5, runTrailPct: 15, takeProfitPct: 0, stopLossPct: 20,
      waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, trailStartPct: 0, maxSlippagePct: 2, maxPriceImpactPct: 3, buySlippagePct: 1.5,
      dailyLossLimit: 5, totalLossLimit: 10, maxBuysPerDay: 6, minLiquidity: 40000, solReserve: 0.02,
      rugGuard: true, maxTop10Pct: 35, withdrawTo: ''}, null, 1));
    continue;
  }
  const cfg = {
    _note: `AUTO-ADDED ${new Date(x.addedAt).toISOString().slice(0, 16)} UTC from the screener. ${x.test}. Real money, $5 a buy.`,
    coinName: x.symbol, contract: x.mint, pool: x.pool, auto: true,
    budget: 5, buySize: 5, dipFromHighPct: x.rule.dip, takeProfitPct: x.rule.tp, stopLossPct: x.rule.sl,
    waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, trailStartPct: 0, trailPct: 20,
    maxSlippagePct: 2, maxPriceImpactPct: 3, buySlippagePct: 1, dailyLossLimit: 5, totalLossLimit: 10, maxBuysPerDay: 4,
    minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''
  };
  fs.writeFileSync(`${DIR}/${key}-config.json`, JSON.stringify(cfg, null, 1));
}
