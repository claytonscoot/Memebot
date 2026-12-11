// Daily-breakout backtest data: universe of Solana memecoins + GT daily & hourly candles.
import fs from 'fs'; import zlib from 'zlib';
const sl=ms=>new Promise(r=>setTimeout(r,ms));
const NET=process.env.NET||'solana';const GT=`https://api.geckoterminal.com/api/v2/networks/${NET}/`;
const J='https://lite-api.jup.ag/tokens/v2/';
let last=0;
async function gt(path){for(let k=0;k<5;k++){const w=last+2300-Date.now();if(w>0)await sl(w);last=Date.now();try{const r=await fetch(GT+path,{headers:{accept:'application/json'}});if(r.status===429){await sl(15000);continue}if(!r.ok)return null;return await r.json()}catch(e){await sl(3000)}}return null}
const SKIP=new Set(['SOL','WSOL','USDC','USDT','USDS','PYUSD','JUP','RAY','JTO','PYTH','MSOL','JITOSOL','BSOL','JUPSOL','INF','WBTC','CBBTC','WETH','ETH','BTC','ORCA','HNT','RENDER','W','KMNO','DRIFT','TNSR','ZBTC','SSOL','HSOL','USD1','USDG','EURC','FDUSD','USDE','SUSDE','CASH','DSOL','VSOL','BNSOL','LST','JLP','XBTC','TRX','SUI','XRP','ADA','LINK','AVAX','CBETH','WSTETH','WEETH','RETH','DAI','USDBC','EZETH','LBTC','TBTC','AERO','MORPHO','WELL','EURC','GHO','CRVUSD','USR','OUSDT','USDZ']);
const toks=new Map(); // mint -> {sym, mc, src}
const add=(mint,sym,mc,src,extra={})=>{if(!mint||SKIP.has((sym||'').toUpperCase()))return;const t=toks.get(mint)||{mint,sym,mc:0,src:[]};t.mc=Math.max(t.mc||0,mc||0);if(!t.src.includes(src))t.src.push(src);Object.assign(t,extra);toks.set(mint,t)};
if(NET==='solana')for(const l of ['toptraded/24h','toptrending/24h','toporganicscore/24h','toptraded/6h','toptrending/6h','toptrending/1h']){try{const a=await (await fetch(J+l+'?limit=100')).json();for(const t of a||[])add(t.id,t.symbol,t.mcap,'jup:'+l,{jup:{mcap:t.mcap,price:t.usdPrice,liq:t.liquidity,holders:t.holderCount,created:t.firstPool?.createdAt,mintOff:t.audit?.mintAuthorityDisabled,freezeOff:t.audit?.freezeAuthorityDisabled,top10:t.audit?.topHoldersPercentage,org:t.organicScore,cats:t.tags}})}catch(e){console.log('ERR',l,e.message)}await sl(1200)}
console.log('after jup',toks.size);
const poolOf=new Map();
const takePools=(j,src)=>{for(const p of j?.data||[]){const a=p.attributes;const base=p.relationships?.base_token?.data?.id?.replace(NET+'_','');const sym=(a.name||'').split(' / ')[0];const mc=+a.market_cap_usd||+a.fdv_usd||0;if(!base)continue;add(base,sym,mc,src);const liq=+a.reserve_in_usd||0;const cur=poolOf.get(base);if(!cur||liq>cur.liq)poolOf.set(base,{pool:a.address,liq,price:+a.base_token_price_usd,mc:+a.market_cap_usd||0,fdv:+a.fdv_usd||0,created:a.pool_created_at})}};
for(let p=1;p<=10;p++)takePools(await gt(`pools?page=${p}&sort=h24_volume_usd_desc`),'gt:vol');
for(let p=1;p<=10;p++)takePools(await gt(`trending_pools?page=${p}&duration=24h`),'gt:trend');
for(let p=1;p<=5;p++)takePools(await gt(`pools?page=${p}&sort=h24_tx_count_desc`),'gt:tx');
if(NET!=='solana'){for(let p=1;p<=10;p++)takePools(await gt(`trending_pools?page=${p}&duration=6h`),'gt:trend6');for(let p=1;p<=10;p++)takePools(await gt(`trending_pools?page=${p}&duration=1h`),'gt:trend1');}
if(NET==='solana')try{for(const c of JSON.parse(fs.readFileSync('bot/bounce-coins.json','utf8')))add(c.mint,c.symbol,0,'bounce')}catch(e){}
for(const q of ['tagger','TAG']){const j=await gt(`../../search/pools?query=${q}&network=${NET}&page=1`);for(const p of (j?.data||[]).slice(0,5)){const base=p.relationships?.base_token?.data?.id?.replace(NET+'_','');console.log('search',q,p.attributes.name,base,p.attributes.market_cap_usd,p.attributes.fdv_usd);}takePools({data:(j?.data||[]).filter(p=>/^TAG /i.test(p.attributes.name||'')).slice(0,2)},'owner')}
console.log('universe',toks.size);
const list=[...toks.values()];
const out=[];let n=0;const T0=Date.now();
for(const t of list){n++;let P=poolOf.get(t.mint);
  if(!P){const j=await gt(`tokens/${t.mint}/pools?page=1`);const a=j?.data?.[0]?.attributes;if(a)P={pool:a.address,liq:+a.reserve_in_usd||0,price:+a.base_token_price_usd,mc:+a.market_cap_usd||0,fdv:+a.fdv_usd||0,created:a.pool_created_at,name:a.name}}
  if(!P){console.log('nopool',t.sym);continue}
  const mcNow=t.jup?.mcap||P.mc||P.fdv||t.mc; if(!(mcNow>=1e6)){continue}
  const d=await gt(`pools/${P.pool}/ohlcv/day?limit=1000&currency=usd&token=base`);
  const D=(d?.data?.attributes?.ohlcv_list||[]).slice().reverse();
  if(D.length<20){console.log('short',t.sym,D.length);continue}
  let H=[];let before='';for(let k=0;k<3;k++){const h=await gt(`pools/${P.pool}/ohlcv/hour?limit=1000&currency=usd&token=base${before}`);const L=h?.data?.attributes?.ohlcv_list||[];if(!L.length)break;H=L.concat(H.length?H:[]);before='&before_timestamp='+L[L.length-1][0];if(L.length<1000)break}
  H=[...new Map(H.map(x=>[x[0],x])).values()].sort((a,b)=>a[0]-b[0]);
  const price=t.jup?.price||P.price;const supply=price>0?mcNow/price:null;
  out.push({net:NET,mint:t.mint,sym:t.sym,src:t.src,pool:P.pool,liq:P.liq,mcNow,price,supply,created:t.jup?.created||P.created,jup:t.jup||null,D,H});
  if(n%20===0){console.log('progress',n,'/',list.length,'kept',out.length);fs.writeFileSync(NET==='solana'?'daily.json.gz':`daily-${NET}.json.gz`,zlib.gzipSync(JSON.stringify({at:Date.now(),partial:true,coins:out})));}
  if(Date.now()-T0>(+process.env.BUDGET_MIN||95)*60e3){console.log('time budget hit');break}
}
fs.writeFileSync(NET==='solana'?'daily.json.gz':`daily-${NET}.json.gz`,zlib.gzipSync(JSON.stringify({at:Date.now(),coins:out})));
console.log('DONE kept',out.length,'of',list.length);
