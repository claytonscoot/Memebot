const M='5dvXTZ5qwgafnHtwu3Ls3QrWx1U4LQsFeCuJgkk4QEC6';
const j=async u=>{for(let i=0;i<4;i++){const r=await fetch(u,{headers:{accept:'application/json'}});if(r.ok)return r.json();await new Promise(s=>setTimeout(s,3000));}return null;};
const t=await j(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${M}?include=top_pools`);
const a=t?.data?.attributes||{};console.log('name',a.name,a.symbol,'fdv',a.fdv_usd,'mc',a.market_cap_usd,'supply',a.normalized_total_supply);
const pool=t?.data?.relationships?.top_pools?.data?.[0]?.id?.replace('solana_','');console.log('pool',pool);
const o=await j(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=200&token=base`);
for(const c of (o?.data?.attributes?.ohlcv_list||[]).reverse()){const d=new Date(c[0]*1000);if(d.getUTCHours()<22)continue;console.log(d.toISOString().slice(11,16),c.slice(1,5).map(x=>x.toPrecision(4)).join(' '),'vol',Math.round(c[5]));}
const h=await j(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=30&token=base`);
console.log('hourly (UTC o h l c)');for(const c of (h?.data?.attributes?.ohlcv_list||[]).reverse())console.log(new Date(c[0]*1000).toISOString().slice(5,16),c.slice(1,5).map(x=>x.toPrecision(4)).join(' '));
