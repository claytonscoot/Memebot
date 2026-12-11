const h=await (await fetch('https://memebot-live-bots.onrender.com/state/audit-data/history.json')).json();
const P=(h.positions||[]).filter(x=>x&&x.pnl!=null&&x.ctx);
const t=c=>c?.mom?'momentum':c?.dip?'dip':c?.bounce?'bounce':c?.updh?'up-hour-and-day':'confidence';
const g={};for(const x of P){if(!(x.capIn>0))continue;const k=t(x.ctx);(g[k]=g[k]||[]).push(x);}
console.log('positions',(h.positions||[]).length,'withctx',P.length);
for(const [k,a] of Object.entries(g)){const avg=a.reduce((s,x)=>s+x.pnl/x.capIn,0)/a.length*100;const last10=a.slice(-10);console.log('TYPE',k,'n',a.length,'wins',a.filter(x=>x.pnl>0).length,'pnl',a.reduce((s,x)=>s+x.pnl,0).toFixed(2),'avg%',avg.toFixed(2),'firstAt',new Date(a[0].at||a[0].closedAt||0).toISOString(),'lastAt',new Date(a[a.length-1].at||0).toISOString());}
console.log('keys',Object.keys(P[P.length-1]).join(','));
