const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const H=await j('audit-data/history.json'); const P=(H?.positions||[]).filter(p=>Number.isFinite(p.pnl)&&p.capIn>0);
const pct=p=>p.pnl/p.capIn*100;
const st=(n,a)=>{const w=a.filter(p=>p.pnl>0);console.log(n,JSON.stringify({n:a.length,wins:w.length,sum:+a.reduce((s,p)=>s+p.pnl,0).toFixed(2),avgPct:a.length?+(a.reduce((s,p)=>s+pct(p),0)/a.length).toFixed(1):null}));};
st('ALL',P);
const h=p=>p.ctx?.ch1h; st('1h<0',P.filter(p=>h(p)!=null&&h(p)<0)); st('1h>=0',P.filter(p=>h(p)!=null&&h(p)>=0)); st('1h?',P.filter(p=>h(p)==null));
st('1h<-5',P.filter(p=>h(p)!=null&&h(p)<-5));
const mom=p=>p.thesis?.mom||p.mom||/Momentum/i.test(p.why||'');
st('mom 1h<0',P.filter(p=>mom(p)&&h(p)<0)); st('rest 1h<0',P.filter(p=>!mom(p)&&h(p)<0));
for (const k of [10,15,20]) { const a=P.filter(p=>(p.mfePct||0)>=k), leak=a.filter(p=>p.pnl<=0);
  let gain=0; for(const p of a){const keep=p.mfePct*0.5-2.7; if(k>=15&&keep>pct(p)) gain+=(keep-pct(p))/100*p.capIn;}
  console.log('MFE'+k, JSON.stringify({n:a.length, endedLoss:leak.length, lossSum:+leak.reduce((s,p)=>s+p.pnl,0).toFixed(2), keepHalfGain:+gain.toFixed(2), list:a.map(p=>[p.coin,+p.mfePct.toFixed(0),+pct(p).toFixed(1),+p.pnl.toFixed(2)])})); }
const byWhy={};for(const p of P){const k=(p.why||'?').replace(/[0-9.$%+−-]+/g,'#').slice(0,40);(byWhy[k]||=[]).push(p);}
for(const [k,a] of Object.entries(byWhy).sort((x,y)=>y[1].length-x[1].length).slice(0,12)) st('WHY '+k,a);
const stops=P.filter(p=>/stop/i.test(p.why||'')); console.log('STOPS',JSON.stringify(stops.slice(-25).map(p=>[p.coin,+pct(p).toFixed(1),p.stopPct??p.plan?.stop??null,+(p.maePct||0).toFixed(1)])));
console.log('KEYS',Object.keys(P[0]||{}).join(','),'ctx',Object.keys(P[0]?.ctx||{}).join(','));
