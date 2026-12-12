const M=process.env.MINT||'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5';const sl=ms=>new Promise(r=>setTimeout(r,ms));
const t=(await (await fetch('https://lite-api.jup.ag/tokens/v2/search?query='+M)).json())[0];const sup=t.mcap/t.usdPrice;
console.log('NOW',JSON.stringify({mc:t.mcap,price:t.usdPrice,liq:t.liquidity,ch1h:t.stats1h?.priceChange,ch24h:t.stats24h?.priceChange}));
const p=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${M}/pools?page=1`)).json();const pool=p.data[0].attributes.address;
for(const [tf,ag,lim,w] of [['minute',15,200,3],['hour',1,200,3],['day',1,180,3]]){await sl(6000);
 const o=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/${tf}?aggregate=${ag}&limit=${lim}`)).json();
 const L=(o.data?.attributes?.ohlcv_list||[]).slice().reverse();const mc=x=>+(x*sup/1e6).toFixed(2);
 const lows=[],highs=[];for(let i=w;i<L.length-w;i++){const s=L.slice(i-w,i+w+1);if(L[i][3]===Math.min(...s.map(x=>x[3])))lows.push([new Date(L[i][0]*1e3).toISOString().slice(5,16),mc(L[i][3])]);if(L[i][2]===Math.max(...s.map(x=>x[2])))highs.push([new Date(L[i][0]*1e3).toISOString().slice(5,16),mc(L[i][2])]);}
 console.log(tf+ag,'bars',L.length,'from',new Date(L[0][0]*1e3).toISOString().slice(0,16),'hi',mc(Math.max(...L.map(x=>x[2]))),'lo',mc(Math.min(...L.map(x=>x[3]))),'last',mc(L[L.length-1][4]));
 console.log(' LOWS',JSON.stringify(lows.slice(-14)));console.log(' HIGHS',JSON.stringify(highs.slice(-14)));
 if(tf==='minute')console.log(' last8',JSON.stringify(L.slice(-8).map(x=>[new Date(x[0]*1e3).toISOString().slice(11,16),mc(x[1]),mc(x[2]),mc(x[3]),mc(x[4]),Math.round(x[5])])));}
