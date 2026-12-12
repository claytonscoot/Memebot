const M='5z3EqYQo9HiCEs3R84RCDMu2n7anpDMxRhdK8PSWmrRC', SUP=9057139.228439942/0.016303549642254757;
const p=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${M}/pools?page=1`)).json();
const pool=p.data[0].attributes.address; console.log('pool',pool);
const d=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=200&currency=usd&token=base`)).json();
const rows=d.data.attributes.ohlcv_list.sort((a,b)=>a[0]-b[0]);
for (const [t,o,h,l,c] of rows) if (t*1000>=Date.parse('2026-12-12T02:30:00Z')) console.log(new Date(t*1000-6*3.6e6).toISOString().slice(11,16),'o',(o*SUP/1e6).toFixed(2),'h',(h*SUP/1e6).toFixed(2),'l',(l*SUP/1e6).toFixed(2),'c',(c*SUP/1e6).toFixed(2));
