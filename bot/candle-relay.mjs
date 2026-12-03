// Candle relay (Dec 3, MB-53): GeckoTerminal refuses most requests from the Render server's shared address, but works
// from GitHub Actions. This runs on Actions (free), downloads hourly and daily candles for the coins the live server
// asks for (audit-data/candle-wants.json), and writes one file the server reads from the candle-data branch.
// Public market data only: no wallet, no keys, no trades.
// node bot/candle-relay.mjs wants.json out/candles.json
import fs from 'node:fs';
const [WANTS, OUT] = process.argv.slice(2);
const GTB = 'https://api.geckoterminal.com/api/v2/networks/solana', GAP = 2500;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let wants = []; try { wants = JSON.parse(fs.readFileSync(WANTS, 'utf8')).coins || []; } catch (e) {}
let out = {at: 0, coins: {}}; try { out = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
const stats = {requests: 0, ok: 0, limited: 0, errors: 0}; let backoff = 0;
async function get(url) {
  for (let i = 0; i < 3; i++) {
    if (backoff) { await sleep(backoff); }
    stats.requests++;
    try {
      const r = await fetch(url, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(15000)});
      if (r.status === 429) { stats.limited++; backoff = Math.min(60e3, backoff ? backoff * 2 : 10e3); continue; }
      backoff = 0; if (!r.ok) { stats.errors++; return null; } stats.ok++; return await r.json();
    } catch (e) { stats.errors++; } finally { await sleep(GAP); }
  }
  return null;
}
const rowsOf = d => (d?.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c, v]) => ({t: t * 1000, o: +o, h: +h, l: +l, c: +c, v: +v})).sort((a, b) => a.t - b.t);
const t0 = Date.now(), budgetMs = +(process.env.BUDGET_MS || 12 * 60e3);
// open positions and the owner's bots first (lowest prio number), then the rest
wants.sort((a, b) => (a.prio ?? 9) - (b.prio ?? 9));
for (const w of wants) {
  if (Date.now() - t0 > budgetMs) break;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w.mint || '')) continue;
  const c = out.coins[w.mint] ||= {mint: w.mint};
  if (w.pool && !c.pool) c.pool = w.pool;
  if (!c.pool) { const d = await get(`${GTB}/tokens/${w.mint}/pools?page=1`); c.pool = d?.data?.[0]?.attributes?.address || null; if (!c.pool) continue; }
  const now = Date.now();
  if (!c.h1 || now - c.h1.at > 25 * 60e3) { const d = await get(`${GTB}/pools/${c.pool}/ohlcv/hour?aggregate=1&limit=168&currency=usd&token=base`); const rows = rowsOf(d); if (rows.length) c.h1 = {rows, at: Date.now()}; }
  if (!c.d1 || now - c.d1.at > 6 * 3.6e6) { const d = await get(`${GTB}/pools/${c.pool}/ohlcv/day?aggregate=1&limit=180&currency=usd&token=base`); const rows = rowsOf(d); if (rows.length) c.d1 = {rows, at: Date.now()}; }
}
// drop coins nobody asked for in 24 h
const keep = new Set(wants.map(w => w.mint)); for (const m of Object.keys(out.coins)) if (!keep.has(m) && Date.now() - (out.coins[m].h1?.at || 0) > 864e5) delete out.coins[m];
out.at = Date.now(); out.stats = stats;
fs.writeFileSync(OUT, JSON.stringify(out));
console.log(`relay: ${wants.length} wanted, ${Object.values(out.coins).filter(c => c.h1).length} with hourly, ${Object.values(out.coins).filter(c => c.d1).length} with daily, requests ${stats.requests} ok ${stats.ok} limited ${stats.limited}`);
