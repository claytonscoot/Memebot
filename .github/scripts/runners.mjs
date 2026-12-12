const J='https://lite-api.jup.ag/tokens/v2/';const seen=new Map();const sl=ms=>new Promise(r=>setTimeout(r,ms));
for(const l of ['toptraded/5m','toptraded/1h','toptraded/6h','toptrending/5m','toptrending/1h','toptrending/6h','toporganicscore/1h','toporganicscore/6h']){try{const a=await (await fetch(J+l+'?limit=100')).json();for(const t of a||[])seen.set(t.id,t);}catch(e){console.log('ERR',l,e.message)}await sl(300)}
const nm={};for(const t of seen.values()){const k=(t.symbol||'').toLowerCase();nm[k]=(nm[k]||0)+1;}
console.log('seen',seen.size);
let C=[...seen.values()].filter(t=>t.mcap>=1e6&&t.liquidity>=5e4&&t.audit?.mintAuthorityDisabled&&t.audit?.freezeAuthorityDisabled&&!t.audit?.isSus&&(t.stats1h?.priceChange??0)>0&&!/^(SOL|USDC|USDT|JUP|WBTC|ETH|cbBTC|JitoSOL|mSOL)$/i.test(t.symbol));
C.forEach(t=>{t.v1h=(t.stats1h?.buyVolume||0)+(t.stats1h?.sellVolume||0)});const W=['C5xph2yL6gMdxmuLGxJBkGpmuDFfyi5fqkBNhvL6pump','DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP','2j5SaS7xy776qCBpyPQbZjyQSAtKiFgrwjfErthnW2ZM','MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5','8x5VqbHA8D7NkD52uNuS5nnt3PwA8pLD34ymskeSo2Wn'];C=C.filter(t=>W.includes(t.id));
console.log('passing',C.length);
const S='https://memebot-live-bots.onrender.com/state/';let F={};try{F=await (await fetch(S+'audit-data/funnel.json')).json();}catch(e){}
for(const t of C){let ch=null;try{const p=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${t.id}/pools?page=1`)).json();const pool=p.data?.[0]?.attributes?.address;if(pool){await sl(6000);const o=await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=15&limit=96`)).json();const L=(o.data?.attributes?.ohlcv_list||[]).slice().reverse();
 if(L.length>=32){const lo=a=>Math.min(...a.map(x=>x[3])),hi=a=>Math.max(...a.map(x=>x[2]));const n=L.length,last=L[n-1][4];
  const b=[L.slice(n-24,n-16),L.slice(n-16,n-8),L.slice(n-8)];// three 2h blocks
  const lows=b.map(lo),highs=b.map(hi);const hi24=hi(L);
  ch={lows2h:lows.map(x=>+(x/last).toFixed(3)),highs2h:highs.map(x=>+(x/last).toFixed(3)),higherLows:lows[0]<lows[1]&&lows[1]<lows[2],higherHighs:highs[0]<highs[1]&&highs[1]<highs[2],underHi24pct:+((1-last/hi24)*100).toFixed(1),up6h:+((last/L[n-24][1]-1)*100).toFixed(1),bars:n};}}}catch(e){ch={err:e.message}}
 await sl(6000);
 const h=(F.hunt||[]).find(x=>x.mint===t.id);
 console.log('RUN',JSON.stringify({sym:t.symbol,name:t.name,mint:t.id,mc:Math.round(t.mcap),liq:Math.round(t.liquidity),holders:t.holderCount,ch5m:t.stats5m?.priceChange,ch1h:t.stats1h?.priceChange,ch6h:t.stats6h?.priceChange,ch24h:t.stats24h?.priceChange,v1h:Math.round(t.v1h),bs1h:+((t.stats1h?.buyVolume||0)/Math.max(1,t.stats1h?.sellVolume||0)).toFixed(2),org:Math.round(t.organicScore||0),top10:t.audit?.topHoldersPercentage,dev:t.audit?.devBalancePercentage,age_d:t.firstPool?.createdAt?+((Date.now()-Date.parse(t.firstPool.createdAt))/8.64e7).toFixed(1):null,sameSym:nm[(t.symbol||'').toLowerCase()],chart:ch,bot:h?{conf:h.conf,blocked:h.blocked,hold:h.holding}:null}));}
