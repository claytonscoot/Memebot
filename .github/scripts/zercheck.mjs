// Read-only: ZEREBRO open trade state + 5-min candles since buy (owner Dec 5 12:55 PM CT).
const S='https://memebot-live-bots.onrender.com/state/', GT='https://api.geckoterminal.com/api/v2/networks/solana';
const j=async u=>{for(let k=0;k<6;k++){const r=await fetch(u,{headers:{accept:'application/json'}});if(r.ok)return r.json();if(r.status!==429)throw new Error(u+' '+r.status);await new Promise(z=>setTimeout(z,15000));}};
const s=await j(S+'bounce-data/8x5VqbHA.json'); const p=s.pos;
const sm={...p}; for(const k of Object.keys(sm)) if(JSON.stringify(sm[k]??'').length>600) sm[k]='[big]';
console.log('POS',JSON.stringify(sm)); console.log('INFO supply',s.info?.supply,'price',s.price,'waiting',s.waiting);
console.log('DEC',JSON.stringify((s.decisions||s.decide||[]).filter(d=>d.at>=p.at).slice(-40)).slice(0,6000));
console.log('LOG',JSON.stringify((s.log||[]).slice(-40)).slice(0,5000));
const pools=await j(`${GT}/tokens/${s.mint||s.cfg?.contract}/pools?page=1`); const pool=pools.data[0].attributes.address;
const c=await j(`${GT}/pools/${pool}/ohlcv/minute?aggregate=5&limit=200&currency=usd&token=base`);
const L=c.data.attributes.ohlcv_list.filter(x=>x[0]*1000>=p.at-6e5).sort((a,b)=>a[0]-b[0]);
console.log('CANDLES t,o,h,l,c (%vs entry)'); for(const x of L) console.log(new Date(x[0]*1000).toISOString().slice(11,16), ...[1,2,3,4].map(i=>((x[i]/p.entry-1)*100).toFixed(1)));
