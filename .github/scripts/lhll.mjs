// For every real buy: the 5-min candles before the buy. Flags: lower highs + lower lows (last 3 closed candles), price under a falling EMA9.
const h=await (await fetch('https://memebot-live-bots.onrender.com/state/audit-data/history.json')).json();
console.log('keys',Object.keys((h.positions||[])[0]||{}).join(','));
const FM={}; for(const x of h.positions||[]){ if(!x||!x.file) continue; if(!(x.file in FM)){ try{ const r=await fetch('https://memebot-live-bots.onrender.com/state/'+x.file.replace(/^\.?\/?/,'')); const s=r.ok?await r.json():{}; FM[x.file]=s.mint||s.cfg?.contract||null; }catch(e){FM[x.file]=null;} } x.mint=FM[x.file]; }
console.log('files',Object.keys(FM).length,'withMint',Object.values(FM).filter(Boolean).length, Object.keys(FM).slice(0,3).join(' '));
const P=(h.positions||[]).filter(x=>x&&x.mint&&x.openedAt&&x.pnl!=null&&x.capIn>0);
console.log('n',P.length);
const sleep=ms=>new Promise(r=>setTimeout(r,ms)); const pools={};
async function gj(u){for(let i=0;i<4;i++){const r=await fetch(u);if(r.status===429){await sleep(15000);continue;}if(!r.ok)return null;return r.json();}return null;}
for(const x of P){
  try{
    let pool=pools[x.mint]; if(!pool){const p=await gj(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${x.mint}/pools?page=1`); pool=pools[x.mint]=p?.data?.[0]?.attributes?.address; await sleep(2200);}
    if(!pool){console.log('X',x.coin,'nopool');continue;}
    const ts=Math.floor(x.openedAt/1000);
    const d=await gj(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=5&limit=20&before_timestamp=${ts}&currency=usd&token=base`); await sleep(2200);
    const rows=(d?.data?.attributes?.ohlcv_list||[]).sort((a,b)=>a[0]-b[0]).filter(r=>r[0]+300<=ts);
    if(rows.length<12){console.log('X',x.coin,'few',rows.length);continue;}
    const c=rows.map(r=>+r[4]),hi=rows.map(r=>+r[2]),lo=rows.map(r=>+r[3]),n=rows.length;
    const lhll=hi[n-1]<hi[n-2]&&hi[n-2]<hi[n-3]&&lo[n-1]<lo[n-2]&&lo[n-2]<lo[n-3];
    const lh2=hi[n-1]<hi[n-2]&&lo[n-1]<lo[n-2];
    const ema=a=>{let e=a[0];const k=2/10;const out=[];for(const v of a){e=v*k+e*(1-k);out.push(e);}return out;};
    const E=ema(c), falling=E[n-1]<E[n-4], under=c[n-1]<E[n-1];
    console.log('R '+JSON.stringify({coin:x.coin,o:x.openedAt,pnl:x.pnl,cap:x.capIn,pct:x.pnl/x.capIn*100,lhll,lh2,emaDown:falling&&under,under}));
  }catch(e){console.log('X',x.coin,String(e.message).slice(0,60));}
}
