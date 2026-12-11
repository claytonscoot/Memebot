// Quick multi-timeframe dump for named coins: node coinlook.mjs <net> <mint,...>
const [NET, MINTS] = process.argv.slice(2); const sl = ms => new Promise(r => setTimeout(r, ms));
const GT = `https://api.geckoterminal.com/api/v2/networks/${NET}/`;
async function gt(p) { for (let k = 0; k < 6; k++) { await sl(2200); try { const r = await fetch(GT + p); if (r.status === 429) { await sl(12000); continue; } if (!r.ok) return null; return await r.json(); } catch (e) {} } return null; }
for (const m of MINTS.split(',')) {
  const p = await gt(`tokens/${m}/pools?page=1`); const a = p?.data?.[0]?.attributes; if (!a) { console.log('NOPOOL', m); continue; }
  const out = {mint: m, name: a.name, pool: a.address, price: +a.base_token_price_usd, mc: +a.market_cap_usd || +a.fdv_usd, liq: +a.reserve_in_usd, created: a.pool_created_at, ch: a.price_change_percentage};
  for (const [k, q] of [['day', 'day?limit=1000'], ['h4', 'hour?aggregate=4&limit=500'], ['h1', 'hour?limit=300'], ['m15', 'minute?aggregate=15&limit=200']]) {
    const d = await gt(`pools/${a.address}/ohlcv/${q}&currency=usd&token=base`); out[k] = (d?.data?.attributes?.ohlcv_list || []).slice().reverse(); }
  console.log('LOOK', JSON.stringify(out));
}
