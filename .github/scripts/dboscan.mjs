// LIVE scan: which trending / top-traded Solana coins ($10M+) show the TAG pattern right now (daily, 4h, 1h).
import {dboSignal, dboParams, toH4, qbbSignal, QBB} from '../../bot/dbo.mjs';
const sl=ms=>new Promise(r=>setTimeout(r,ms));
const NET=process.env.NET||'solana';const GT=`https://api.geckoterminal.com/api/v2/networks/${NET}/`;const J='https://lite-api.jup.ag/tokens/v2/';
let last=0;async function gt(p){for(let k=0;k<5;k++){const w=last+2300-Date.now();if(w>0)await sl(w);last=Date.now();try{const r=await fetch(GT+p);if(r.status===429){await sl(15000);continue}if(!r.ok)return null;return await r.json()}catch(e){await sl(3000)}}return null}
const SKIP=/^(W?SOL|USDC|USDT|USDS|PYUSD|JUP|RAY|JTO|PYTH|\w*SOL|WBTC|CBBTC|WETH|ETH|BTC|ORCA|HNT|RENDER|W|USD1|USDG|EURC|JLP|TRX|SUI|XRP)$/i;
const toks=new Map();
if(NET==='solana')for(const l of ['toptrending/1h','toptrending/6h','toptrending/24h','toptraded/1h','toptraded/6h','toptraded/24h','toporganicscore/1h','toporganicscore/24h']){try{const a=await (await fetch(J+l+'?limit=100')).json();for(const t of a||[])if(!SKIP.test(t.symbol||'')&&(t.mcap||0)>=1e7)toks.set(t.id,t)}catch(e){}await sl(1200)}
if(NET!=='solana'){const SK2=/^(WBNB|BNB|BTCB|CAKE|BUSD|FDUSD|USD1|XAUT|SOLVBTC|SLISBNB|WETH|USDC|USDT|DAI|USDBC|CBBTC|CBETH|WSTETH|WEETH|EURC|AERO|EZETH|LBTC|TBTC|ETH|RETH|GHO|MORPHO|WELL)$/i;
 for(const q of ['trending_pools?duration=24h','trending_pools?duration=6h','trending_pools?duration=1h','pools?sort=h24_volume_usd_desc'])for(let p=1;p<=5;p++){const j=await gt(q+(q.includes('?')?'&':'?')+'page='+p);for(const x of j?.data||[]){const a=x.attributes;const id=x.relationships?.base_token?.data?.id?.replace(NET+'_','');const sym=(a.name||'').split(' / ')[0];const mc=+a.market_cap_usd||+a.fdv_usd||0;if(!id||SK2.test(sym)||mc<1e7)continue;const cur=toks.get(id);if(!cur||+a.reserve_in_usd>cur.liquidity)toks.set(id,{id,symbol:sym,mcap:mc,usdPrice:+a.base_token_price_usd,liquidity:+a.reserve_in_usd,pool:a.address,stats1h:{priceChange:+a.price_change_percentage?.h1},stats24h:{priceChange:+a.price_change_percentage?.h24},audit:{mintAuthorityDisabled:null,freezeAuthorityDisabled:null}})}}}
console.log('candidates $10M+',NET,toks.size);
const rows=c=>(c||[]).map(([t,o,h,l,cl,v])=>({t:+t,o:+o,h:+h,l:+l,c:+cl,v:+v})).sort((a,b)=>a.t-b.t);
const hits=[];
for(const t of toks.values()){
  let pool=t.pool;if(!pool){const p=await gt(`tokens/${t.id}/pools?page=1`);pool=p?.data?.[0]?.attributes?.address;}if(!pool)continue;
  const D=rows((await gt(`pools/${pool}/ohlcv/day?limit=120&currency=usd&token=base`))?.data?.attributes?.ohlcv_list);
  const H=rows((await gt(`pools/${pool}/ohlcv/hour?limit=1000&currency=usd&token=base`))?.data?.attributes?.ohlcv_list);
  const supply=t.mcap/t.usdPrice;const a=t.audit||{};
  const safe=a.mintAuthorityDisabled===true&&a.freezeAuthorityDisabled===true&&!a.isSus;
  const res={net:NET,sym:t.symbol,mint:t.id,mc:Math.round(t.mcap),liq:Math.round(t.liquidity||0),ch1h:t.stats1h?.priceChange,ch24h:t.stats24h?.priceChange,safe,hits:[]};
  // last CLOSED candle and the forming one (forming = "would fire if it closed now")
  for(const [tf,R] of [['day',D],['h4',toH4(H)],['h1',H]]){if(R.length<50&&tf!=='day')continue;
    for(const [lab,i] of [['closed',R.length-2],['now',R.length-1]]){if(i<1)continue;const s=dboSignal(R,i,supply,dboParams(tf));if(s)res.hits.push({tf,lab,at:new Date(R[i].t*1000).toISOString().slice(0,16),dayUp:+(100*s.dayUp).toFixed(1),volX:+(s.volX||0).toFixed(1),dbl:!!s.dbl,higher:s.higher,mcM:+(s.mc/1e6).toFixed(1),baseLowM:+(s.baseLow*supply/1e6).toFixed(1)})}
    // also: any signal in the last 3 days on this chart
    const per=tf==='day'?1:tf==='h4'?6:24;for(let i=Math.max(1,R.length-2-3*per);i<R.length-2;i++){const s=dboSignal(R,i,supply,dboParams(tf));if(s)res.hits.push({tf,lab:'recent',at:new Date(R[i].t*1000).toISOString().slice(0,16),dayUp:+(100*s.dayUp).toFixed(1),mcM:+(s.mc/1e6).toFixed(1)})}
  }
  for(let i=Math.max(1,H.length-8);i<H.length;i++){const q=qbbSignal(H,i,supply,QBB);if(q)res.hits.push({tf:'qbb',lab:i===H.length-1?'now':'recent',at:new Date(H[i].t*1000).toISOString().slice(0,16),mcM:+(q.mc/1e6).toFixed(1),volX:Math.round(q.volX),baseM:[+(q.bLo*supply/1e6).toFixed(1),+(q.bHi*supply/1e6).toFixed(1)]})}
  res.room=null;try{const ath=Math.max(...D.map(r=>r.h));res.athM=+(ath*supply/1e6).toFixed(1)}catch(e){}
  console.log('COIN',JSON.stringify({...res,n:res.hits.length}));
  if(res.hits.length)hits.push(res);
}
console.log('HITS',hits.length);for(const h of hits)console.log('HIT',JSON.stringify(h));
