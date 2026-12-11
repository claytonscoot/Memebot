const S='https://memebot-live-bots.onrender.com/state/';
const C={PENGUIN:'8Jx8AAHj86wbQgUTjGuj6GTTL5Ps3cqxKRTvpaJApump',mihao:'4CxjZyMNoF1p6eXHXHv1TWpS2X47CuUmLwtGe18spump',Jimothy:'Ge87EtsjwRQbHaqQmKRno69RFTwh9bfSsm99XNxTpump'};
let H=[];try{const h=await (await fetch(S+'audit-data/history.json')).json();H=Array.isArray(h)?h:(h.sales||h.trades||[]);}catch(e){console.log('HERR',e.message)}
const day=Date.parse('2026-12-11T06:00:00Z');
for(const s of H){if((s.at||0)>=day)console.log('SALE',JSON.stringify({...s,sig:undefined}).slice(0,600));}
for(const [n,m] of Object.entries(C)){
 try{const j=await (await fetch('https://lite-api.jup.ag/tokens/v2/search?query='+m)).json();const t=j[0];console.log('NOW',n,'mc',Math.round(t.mcap),'price',t.usdPrice,'supply',t.circSupply||t.totalSupply,'1h',t.stats1h?.priceChange,'24h',t.stats24h?.priceChange);}catch(e){console.log('JERR',n,e.message)}
 try{const p=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${m}/pools?page=1`)).json();const pool=p.data?.[0]?.attributes?.address;await new Promise(r=>setTimeout(r,2500));
  const o=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=5&limit=220`)).json();
  const L=(o.data?.attributes?.ohlcv_list||[]).slice().reverse();
  console.log('CANDLES',n,L.length);for(const c of L)if(c[0]*1000>=day+3600e3*0)console.log('C',n,new Date(c[0]*1000).toISOString().slice(11,16),c[1],c[2],c[3],c[4]);
 }catch(e){console.log('GERR',n,e.message)}
 await new Promise(r=>setTimeout(r,2500));
}
