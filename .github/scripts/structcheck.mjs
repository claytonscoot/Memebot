// Read-only: closed funded trades + GeckoTerminal 15-min (10 days) and daily (90 days) candles, for a stop replay.
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 6; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429 && r.status !== 404) throw new Error(u + ' ' + r.status); if (r.status === 404) return null; await sleep(15000); } throw new Error(u + ' 429 x6'); };
const H = await j(S + 'audit-data/history.json');
console.log('POSKEYS', JSON.stringify(Object.keys(H.positions?.[0] || {})), 'TRKEYS', JSON.stringify(Object.keys(H.trades?.[0] || {})));
const P = (H.positions || []).filter(p => p.closedAt);
console.log('POS', JSON.stringify(P));
const fileOf = {}; for (const t of H.trades || []) if (t.file) fileOf[t.coin] = t.file;
const mints = {};
for (const coin of [...new Set(P.map(p => p.coin))]) { const f = fileOf[coin]; if (!f) { console.log('NOFILE', coin); continue; }
  try { const st = await j(S + f); mints[coin] = {mint: st?.mint || st?.cfg?.contract, supply: st?.info?.supply ?? null}; } catch (e) { console.log('ERRST', coin, e.message); } }
console.log('MINTS', JSON.stringify(mints));
for (const [coin, {mint}] of Object.entries(mints)) { if (!mint) continue;
  try { const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); await sleep(2500); const pool = pools?.data?.[0]?.attributes?.address; if (!pool) { console.log('NOPOOL', coin); continue; }
    const m = await j(`${GT}/pools/${pool}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&token=base`); await sleep(2500);
    const d = await j(`${GT}/pools/${pool}/ohlcv/day?aggregate=1&limit=90&currency=usd&token=base`); await sleep(2500);
    const f = x => (x?.data?.attributes?.ohlcv_list || []).map(([ts, o, h, l, c]) => [ts, +(+h).toPrecision(6), +(+l).toPrecision(6), +(+c).toPrecision(6)]);
    console.log('CANDLES', JSON.stringify({coin, mint, m15: f(m), d1: f(d)}));
  } catch (e) { console.log('ERRC', coin, e.message); await sleep(5000); } }
console.log('DONE');
