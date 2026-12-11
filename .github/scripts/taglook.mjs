const sl = ms => new Promise(r => setTimeout(r, ms)); const A = '0x208bf3e7da9639f1eaefa2de78c23396b0682025';
async function gt(u) { for (let k = 0; k < 6; k++) { await sl(2200); try { const r = await fetch('https://api.geckoterminal.com/api/v2/' + u); if (r.status === 429) { await sl(12000); continue; } if (!r.ok) return {err: r.status}; return await r.json(); } catch (e) {} } return null; }
for (const net of ['base', 'bsc', 'eth']) {
  const t = await gt(`networks/${net}/tokens/${A}`); const p = await gt(`networks/${net}/tokens/${A}/pools?page=1`);
  console.log('NET', net, JSON.stringify(t?.data?.attributes || t).slice(0, 600));
  for (const x of (p?.data || []).slice(0, 3)) console.log('POOL', net, x.attributes.address, x.attributes.name, x.attributes.reserve_in_usd, x.attributes.market_cap_usd, x.attributes.fdv_usd, x.relationships?.dex?.data?.id);
  const pool = p?.data?.[0]?.attributes?.address; if (!pool) continue;
  const out = {net, pool, attrs: p.data[0].attributes};
  for (const [k, q] of [['day', 'day?limit=200'], ['h1', 'hour?limit=400'], ['m5', 'minute?aggregate=5&limit=1000']]) { const d = await gt(`networks/${net}/pools/${pool}/ohlcv/${q}&currency=usd&token=base`); out[k] = (d?.data?.attributes?.ohlcv_list || []).slice().reverse(); }
  const tr = await gt(`networks/${net}/pools/${pool}/trades?trade_volume_in_usd_greater_than=0`); out.trades = (tr?.data || []).slice(0, 5).map(x => x.attributes);
  console.log('LOOK', JSON.stringify(out));
}
