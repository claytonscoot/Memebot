// Read-only data dump for the settings sweep (thread "Find the most profitable bot settings").
// Writes out/*.json: history, market history, 5-min GeckoTerminal candles for every coin the bot evaluated.
import fs from 'fs';
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 5; k++) { try { const r = await fetch(u, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(20000)}); if (r.ok) return r.json(); if (r.status !== 429 && r.status < 500) throw new Error(r.status + ' ' + u); } catch (e) { if (String(e.message).match(/^4\d\d /)) throw e; } await sleep(4000 * (k + 1)); } throw new Error('fail ' + u); };
const H = await j(S + 'audit-data/history.json'); fs.writeFileSync('history.json', JSON.stringify(H));
try { fs.writeFileSync('market-history.json', JSON.stringify(await j(S + 'audit-data/market-history.json'))); } catch (e) { console.log('mh', e.message); }
const mints = JSON.parse(fs.readFileSync('../.github/scripts/sweep-mints.json', 'utf8'));
const fileMint = {};
for (const f of [...new Set((H.positions || []).filter(p => p.openedAt > Date.parse('2026-12-03T00:00:00Z')).map(p => p.file).filter(Boolean))]) {
  try { const st = await j(S + f); const m = st.mint || st.cfg?.contract; if (m) { fileMint[f] = m; if (!mints[m]) mints[m] = [Date.parse('2026-12-03T00:00:00Z'), Date.now()]; } } catch (e) { console.log('file', f, e.message); }
}
fs.writeFileSync('filemint.json', JSON.stringify(fileMint));
const C = {}; let n = 0;
for (const m of Object.keys(mints)) {
  try {
    await sleep(1500); const pools = await j(`${GT}/tokens/${m}/pools?page=1`); const pool = pools.data?.[0]?.attributes?.address; if (!pool) continue;
    let before = Math.floor(Date.now() / 1000), rows = [];
    for (let pg = 0; pg < 1; pg++) {
      await sleep(1500);
      const d = await j(`${GT}/pools/${pool}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&token=base&before_timestamp=${before}`);
      const L = d?.data?.attributes?.ohlcv_list || []; if (!L.length) break;
      rows.push(...L.map(([t, o, h, l, c, v]) => [t, +o, +h, +l, +c, +v])); before = Math.min(...L.map(x => x[0]));
      if (before * 1000 < Date.parse('2026-11-29T00:00:00Z')) break;
    }
    rows = [...new Map(rows.map(r => [r[0], r])).values()].sort((a, b) => a[0] - b[0]);
    C[m] = {pool, mc: pools.data[0].attributes.market_cap_usd || pools.data[0].attributes.fdv_usd, rows}; n++;
    if (n % 10 === 0) { console.log('candles', n, new Date().toISOString()); fs.writeFileSync('candles.json', JSON.stringify(C)); }
  } catch (e) { console.log('candle', m, e.message); }
}
fs.writeFileSync('candles.json', JSON.stringify(C));
console.log('done', n, 'coins');
