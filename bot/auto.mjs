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
function backtest(c, r) {
  const trades = []; let pos = null, waitUntil = 0, rearm = 0;
  for (let i = 96; i < c.length; i++) {
    const b = c[i];
    if (pos) {
      const stop = pos.entry * (1 - r.sl / 100), tp = pos.entry * (1 + r.tp / 100);
      let exit = null;
      if (b.l <= stop) exit = Math.min(stop, b.o) * (1 - STOP_WORSE), pos.why = 'stop';
      else if (b.h >= tp) exit = tp;
      if (exit) {
        const out = pos.qty * exit * (1 - SIDE) - SWAP;
        trades.push({t: b.t, pnl: out - SIZE - SWAP});
        if (pos.why === 'stop') rearm = exit * 1.1;
        pos = null; waitUntil = b.t + 3600; continue;
      }
      continue;
    }
    if (b.t < waitUntil) continue;
    if (rearm) { if (b.c >= rearm) rearm = 0; else continue; }
    const hi = Math.max(...c.slice(i - 96, i).map(x => x.h)), buyAt = hi * (1 - r.dip / 100);
    if (b.l <= buyAt) { const fill = Math.min(buyAt, b.o) * (1 + SIDE); pos = {entry: fill, qty: SIZE / fill}; }
  }
  return trades;
}
const RULES = [];
for (const dip of [20, 30, 40]) for (const tp of [30, 50]) for (const sl of [15, 25]) RULES.push({dip, tp, sl});
function evaluate(c) {
  const mid = c[Math.floor((c.length + 96) / 2)].t;
  const res = RULES.map(r => {
    const t = backtest(c, r), a = t.filter(x => x.t < mid), b = t.filter(x => x.t >= mid);
    const s = xs => xs.reduce((p, x) => p + x.pnl, 0);
    return {r, n1: a.length, n2: b.length, p1: s(a), p2: s(b)};
  });
  const pass = res.filter(x => x.n1 >= 3 && x.n2 >= 3 && x.p1 > 0 && x.p2 > 0);
  pass.sort((x, y) => Math.min(y.p1, y.p2) - Math.min(x.p1, x.p2));
  return {best: pass[0] || null, passing: pass.length, of: RULES.length};
}

// ---- pick candidates from the screener ----
let scr;
try { scr = await j('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json?t=' + Date.now()); } catch (e) { console.log('No screener list yet: ' + e.message); process.exit(0); }
const have = new Set([...coins.map(x => x.mint), ...manual]);
const cands = (scr.coins || []).filter(x => x.safe && !x.isNew && (x.ageHours ?? 0) >= 72 && !have.has(x.mint) && !NEVER.has(x.mint)
  && !(checked[x.mint] && Date.now() - checked[x.mint].at < 12 * 3.6e6))
  .sort((a, b) => (b.vol24h || 0) - (a.vol24h || 0)).slice(0, MAX_CHECKS);
console.log(cands.length + ' coins to test');
for (const x of cands) {
  try {
    const p = await j(`${GT}/networks/solana/tokens/${x.mint}/pools?page=1`); await sleep(2500);
    const pool = p.data?.[0]?.attributes?.address; if (!pool) throw new Error('no pool');
    const d = await j(`${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&token=base`); await sleep(2500);
    const c = (d.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, cl]) => ({t, o: +o, h: +h, l: +l, c: +cl})).sort((a, b) => a.t - b.t);
    if (c.length < 400) { checked[x.mint] = {at: Date.now(), pass: false, why: 'not enough chart history (' + c.length + ' bars)'}; continue; }
    const ev = evaluate(c);
    if (!ev.best) { checked[x.mint] = {at: Date.now(), pass: false, why: `no dip rule made money in both halves (0 of ${ev.of})`, symbol: x.symbol}; console.log(x.symbol, 'fail'); continue; }
    const r = ev.best.r;
    checked[x.mint] = {at: Date.now(), pass: true, symbol: x.symbol, rule: r, result: ev.best, passing: ev.passing};
    coins.push({mint: x.mint, symbol: x.symbol, name: x.name, pool, addedAt: Date.now(), rule: r,
      test: `${ev.passing} of ${ev.of} dip rules passed. Best: +$${ev.best.p1.toFixed(2)} on ${ev.best.n1} trades, then +$${ev.best.p2.toFixed(2)} on ${ev.best.n2} ($5 a trade, all costs, ${(c.length / 96).toFixed(1)} days)`});
    console.log('ADDED', x.symbol, JSON.stringify(r));
  } catch (e) { console.log(x.symbol, 'check failed:', e.message); }
}
fs.writeFileSync(DIR + '/coins.json', JSON.stringify(coins, null, 1));
fs.writeFileSync(DIR + '/checked.json', JSON.stringify(checked));
// one engine config per auto coin
for (const x of coins) {
  const key = x.mint.slice(0, 8);
  const cfg = {
    _note: `AUTO-ADDED ${new Date(x.addedAt).toISOString().slice(0, 16)} UTC from the screener. ${x.test}. Real money, $5 a buy.`,
    coinName: x.symbol, contract: x.mint, pool: x.pool, auto: true,
    budget: 5, buySize: 5, dipFromHighPct: x.rule.dip, takeProfitPct: x.rule.tp, stopLossPct: x.rule.sl,
    waitAfterSellMin: 60, rearmPct: 10, maxHoldHours: 0, trailStartPct: 0, trailPct: 20,
    maxSlippagePct: 2, maxPriceImpactPct: 3, buySlippagePct: 1, dailyLossLimit: 5, totalLossLimit: 10, maxBuysPerDay: 4,
    minLiquidity: 40000, solReserve: 0.02, reserveUsd: 20, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''
  };
  fs.writeFileSync(`${DIR}/${key}-config.json`, JSON.stringify(cfg, null, 1));
}
