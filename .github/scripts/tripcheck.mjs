const B='https://memebot-live-bots.onrender.com/state/';
const j = await (await fetch(B+'conf-data/bounce-data_J8PSdNP3.json')).json();
console.log('MINT', j.mint, j.coin); for (const r of j.rows.slice(-30)) console.log('ROW', JSON.stringify(r));
console.log('WHY', JSON.stringify(j.why.slice(-3)));
const t = await (await fetch('https://lite-api.jup.ag/tokens/v2/search?query=' + j.mint)).json(); const x = t[0] || {};
console.log('TOK', JSON.stringify({mc: x.mcap, liq: x.liquidity, holders: x.holderCount, ch5m: x.stats5m?.priceChange, ch1h: x.stats1h?.priceChange, buy5: x.stats5m?.buyVolume, sell5: x.stats5m?.sellVolume, buy1h: x.stats1h?.buyVolume, sell1h: x.stats1h?.sellVolume, audit: x.audit}));
try { const p = await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${j.mint}/pools?page=1`)).json(); const pool = p.data?.[0]?.attributes; console.log('POOL', pool?.address, pool?.reserve_in_usd);
  const o = await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool.address}/ohlcv/minute?aggregate=1&limit=40`)).json(); for (const c of (o.data?.attributes?.ohlcv_list || []).slice(0, 40).reverse()) console.log('C1', new Date(c[0]*1000).toISOString().slice(11,16), c.slice(1).map(v=>+(+v).toPrecision(4)).join(' ')); } catch (e) { console.log('GT', e.message); }
