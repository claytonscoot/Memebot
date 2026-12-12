const sl=ms=>new Promise(r=>setTimeout(r,ms));
const S=await (await fetch('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json')).json();
const C=S.coins.filter(c=>c.safe&&(c.mcap||0)>=1e6);console.log('cands',C.length);
for(const c of C){try{
 let p={};for(let k=0;k<4;k++){const r=await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${c.mint}/pools?page=1`);if(r.status===429){await sl(20000);continue;}p=await r.json();break;}const pool=p.data?.[0]?.attributes?.address;if(!pool){console.log('NOPOOL',c.symbol);continue;}
 await sl(7000);let o={};for(let k=0;k<4;k++){const r=await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/day?aggregate=1&limit=120`);if(r.status===429){await sl(20000);continue;}o=await r.json();break;}
 const L=(o.data?.attributes?.ohlcv_list||[]).slice().reverse().map(x=>[x[0],x[2],x[3],x[4]]);
 console.log('D',JSON.stringify({sym:c.symbol,mint:c.mint,mc:c.mcap,liq:c.liquidity??c.liq,holders:c.holders??c.holderCount,ch1h:c.ch1h,ch24h:c.ch24h,h1:c.spark1h,d:L}));
}catch(e){console.log('ERR',c.symbol,e.message)}await sl(7000);}
