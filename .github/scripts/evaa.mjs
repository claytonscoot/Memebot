const sl=ms=>new Promise(r=>setTimeout(r,ms));
const a=await (await fetch('https://lite-api.jup.ag/tokens/v2/search?query=EVAA')).json();
for(const t of a.slice(0,8))console.log('TOK',JSON.stringify({sym:t.symbol,name:t.name,mint:t.id,mc:Math.round(t.mcap||0),liq:Math.round(t.liquidity||0),holders:t.holderCount,ch1h:t.stats1h?.priceChange,ch24h:t.stats24h?.priceChange,bs1h:+((t.stats1h?.buyVolume||0)/Math.max(1,t.stats1h?.sellVolume||0)).toFixed(2),v1h:Math.round((t.stats1h?.buyVolume||0)+(t.stats1h?.sellVolume||0)),mintOff:t.audit?.mintAuthorityDisabled,freezeOff:t.audit?.freezeAuthorityDisabled,sus:t.audit?.isSus,top10:t.audit?.topHoldersPercentage,dev:t.audit?.devBalancePercentage,org:Math.round(t.organicScore||0),verified:t.isVerified,tags:t.tags,age_d:t.firstPool?.createdAt?+((Date.now()-Date.parse(t.firstPool.createdAt))/8.64e7).toFixed(1):null}));
const t=a.filter(x=>/evaa/i.test(x.symbol)).sort((x,y)=>(y.liquidity||0)-(x.liquidity||0))[0];if(!t)process.exit();
const M=t.id,sup=t.mcap/t.usdPrice;
const p=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${M}/pools?page=1`)).json();const pool=p.data?.[0]?.attributes?.address;console.log('pool',pool,p.data?.[0]?.attributes?.name);
for(const [tf,ag,lim,w] of [['minute',15,200,3],['hour',1,200,3],['day',1,180,2]]){await sl(6000);
 const o=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/${tf}?aggregate=${ag}&limit=${lim}`)).json();
 const L=(o.data?.attributes?.ohlcv_list||[]).slice().reverse();if(!L.length){console.log(tf,'none');continue;}const mc=x=>+(x*sup/1e6).toFixed(2);
 const lows=[],highs=[];for(let i=w;i<L.length-w;i++){const s=L.slice(i-w,i+w+1);if(L[i][3]===Math.min(...s.map(x=>x[3])))lows.push([new Date(L[i][0]*1e3).toISOString().slice(5,16),mc(L[i][3])]);if(L[i][2]===Math.max(...s.map(x=>x[2])))highs.push([new Date(L[i][0]*1e3).toISOString().slice(5,16),mc(L[i][2])]);}
 console.log(tf+ag,'bars',L.length,'from',new Date(L[0][0]*1e3).toISOString().slice(0,16),'hi',mc(Math.max(...L.map(x=>x[2]))),'lo',mc(Math.min(...L.map(x=>x[3]))),'last',mc(L[L.length-1][4]));
 console.log(' LOWS',JSON.stringify(lows.slice(-12)));console.log(' HIGHS',JSON.stringify(highs.slice(-12)));
 if(tf==='minute')console.log(' last8',JSON.stringify(L.slice(-8).map(x=>[new Date(x[0]*1e3).toISOString().slice(11,16),mc(x[2]),mc(x[3]),mc(x[4]),Math.round(x[5])])));}
