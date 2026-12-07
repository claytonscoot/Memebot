const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const H=await j('audit-data/history.json'); const P=(H?.positions||[]);
const mom=P.filter(p=>p.thesis?.mom||p.mom||/Momentum/i.test(p.why||'')), rest=P.filter(p=>!mom.includes(p));
const st=a=>{const w=a.filter(p=>p.pnl>0),l=a.filter(p=>p.pnl<=0);return {n:a.length,wins:w.length,sum:+a.reduce((s,p)=>s+p.pnl,0).toFixed(2),avgW:w.length?+(w.reduce((s,p)=>s+p.pnl,0)/w.length).toFixed(2):0,avgL:l.length?+(l.reduce((s,p)=>s+p.pnl,0)/l.length).toFixed(2):0,avgMfe:+(a.reduce((s,p)=>s+(p.mfePct||0),0)/a.length).toFixed(1),avgHeldMin:Math.round(a.reduce((s,p)=>s+(p.held||0),0)/a.length/6e4)};};
console.log('MOM',JSON.stringify(st(mom))); console.log('REST',JSON.stringify(st(rest)));
for(const p of mom.sort((a,b)=>a.closedAt-b.closedAt)) console.log(' m',p.coin,p.pnl.toFixed(2),'in',p.capIn.toFixed(2),'mfe',(p.mfePct||0).toFixed(1),'mae',(p.maePct||0).toFixed(1),'held',Math.round(p.held/6e4),'conf',p.ctx?.conf,'1h',p.ctx?.ch1h?.toFixed?.(1),'24h',p.ctx?.ch24h?.toFixed?.(1),'liq',Math.round((p.ctx?.liq||0)/1e3)+'K',(p.why||'').slice(0,50));
const big=P.filter(p=>(p.mfePct||0)>=20); console.log('MFE20+',big.length,JSON.stringify(big.map(p=>[p.coin,+(p.mfePct||0).toFixed(0),+p.pnl.toFixed(2)])));
const w=await j('audit-data/wallet.json'); console.log('CASH',w?.solUsd,'coins',w?.coinsUsd);
