// Read-only: today's winning sells, the trade's peak, what the coin did after, and win follow-ups (owner Dec 5 10:21 PM CT).
const S='https://memebot-live-bots.onrender.com/state/', GT='https://api.geckoterminal.com/api/v2/networks/solana';
const j=async u=>{for(let k=0;k<6;k++){try{const r=await fetch(u,{headers:{accept:'application/json'}});if(r.ok)return r.json();if(r.status!==429)return null;}catch(e){} await new Promise(z=>setTimeout(z,15000));}return null;};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const H=await j(S+'audit-data/history.json'); const day0=Date.parse('2026-12-05T06:00:00Z');
const tr=H.trades.filter(t=>t.at>=day0); console.log('ALL TODAY',JSON.stringify(tr.map(t=>({coin:t.coin,at:new Date(t.at).toISOString().slice(11,16),pnl:t.pnl,cost:t.cost,why:(t.why||'').slice(0,90),file:t.file,entry:t.entry,exit:t.exit,high:t.high,held:t.held,partial:t.partial,mom:t.mom}))));
const done={};
for(const t of tr.filter(t=>t.pnl>0)){ if(done[t.file]) continue; done[t.file]=1;
  const st=await j(S+t.file); if(!st){console.log('NOSTATE',t.file);continue;}
  console.log('WINREV',t.coin,JSON.stringify((st.winReviews||[]).filter(r=>r.at>=day0)));
  console.log('TUNE',t.coin,JSON.stringify((st.tuneLog||[]).slice(-5)), JSON.stringify(st.tune?.notes||[]).slice(0,400));
  const mint=st.mint||st.cfg?.contract; await sleep(2500); const pools=await j(`${GT}/tokens/${mint}/pools?page=1`); if(!pools?.data?.length) continue;
  await sleep(4000); const c=await j(`${GT}/pools/${pools.data[0].attributes.address}/ohlcv/minute?aggregate=5&limit=300&currency=usd&token=base`); await sleep(4000);
  const L=(c?.data?.attributes?.ohlcv_list||[]).sort((a,b)=>a[0]-b[0]);
  const sells=tr.filter(x=>x.file===t.file);
  for(const s of sells){ const after=L.filter(x=>x[0]*1000>s.at); const before=L.filter(x=>x[0]*1000<=s.at&&x[0]*1000>=s.at-6*3.6e6);
    const hi=Math.max(...after.map(x=>x[2])), lo=Math.min(...after.map(x=>x[3])), now=after.length?after[after.length-1][4]:null;
    console.log('AFTER',s.coin,new Date(s.at).toISOString().slice(11,16),'exit',s.exit,'hiAfter%',((hi/s.exit-1)*100).toFixed(1),'loAfter%',((lo/s.exit-1)*100).toFixed(1),'now%',now?((now/s.exit-1)*100).toFixed(1):null,'supply',st.info?.supply);
  }
  console.log('C5',t.coin,JSON.stringify(L.filter(x=>x[0]*1000>=sells[sells.length-1].at-8*3.6e6).map(x=>[new Date(x[0]*1000).toISOString().slice(11,16),+x[2].toPrecision(4),+x[3].toPrecision(4),+x[4].toPrecision(4)])));
}
