// Downloads REAL historical candles for the exit-rule simulations (read-only public data, no wallet).
// Run in GitHub Actions (GeckoTerminal is blocked from the dev sandbox): node bot/sim/fetch.mjs out/candles.json
// Coins: every bot coin + the screener's coins with $40K+ liquidity. 5-minute candles, ~3.5 days (1000 bars) each.
import fs from 'node:fs';
const OUT = process.argv[2] || 'candles.json', GT = 'https://api.geckoterminal.com/api/v2/networks/solana', MAX = +(process.env.SIM_COINS || 70);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url) { for (let i = 0; i < 5; i++) { const r = await fetch(url, {headers: {accept: 'application/json'}}); if (r.status === 429) { await sleep(15000 * (i + 1)); continue; } if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); } throw new Error('rate limited'); }
const coins = new Map();
// MINTS_FILE (research, Dec 4): coins that must be fetched first (funded trades and shadow entries), before the usual list
if (process.env.MINTS_FILE) { try { for (const c of JSON.parse(fs.readFileSync(process.env.MINTS_FILE, 'utf8'))) coins.set(c.mint, {mint: c.mint, symbol: c.symbol, pool: null, src: 'research'}); } catch (e) { console.log('MINTS_FILE', e.message); } }
for (const f of fs.readdirSync('bot').filter(f => f.endsWith('-config.json'))) { try { const c = JSON.parse(fs.readFileSync('bot/' + f, 'utf8')); if (c.contract) coins.set(c.contract, {mint: c.contract, symbol: c.coinName, pool: c.pool || null, src: 'bot'}); } catch (e) {} }
try { for (const c of JSON.parse(fs.readFileSync('bot/bounce-coins.json', 'utf8'))) coins.set(c.mint, {mint: c.mint, symbol: c.symbol, pool: c.pool || null, src: 'bounce'}); } catch (e) {}
try { const s = await j('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json?t=' + Date.now());
  for (const c of (s.coins || []).filter(c => c.liq >= 40000).sort((a, b) => b.vol24h - a.vol24h)) if (!coins.has(c.mint)) coins.set(c.mint, {mint: c.mint, symbol: c.symbol, pool: null, src: 'screener', safe: c.safe}); } catch (e) { console.log('screener', e.message); }
const out = {at: Date.now(), tf: '5m', coins: []};
for (const c of [...coins.values()].slice(0, MAX)) {
  try {
    if (!c.pool) { const p = await j(`${GT}/tokens/${c.mint}/pools?page=1`); c.pool = p.data?.[0]?.attributes?.address; await sleep(2500); }
    if (!c.pool) continue;
    const d = await j(`${GT}/pools/${c.pool}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base`); await sleep(2500);
    const bars = (d.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, cl, v]) => [t * 1000, +o, +h, +l, +cl, +v]).sort((a, b) => a[0] - b[0]);
    out.coins.push({...c, bars}); console.log(c.symbol, bars.length); fs.writeFileSync(OUT, JSON.stringify(out)); // saved after every coin
  } catch (e) { console.log(c.symbol, 'fail', e.message); }
}
fs.writeFileSync(OUT, JSON.stringify(out));
