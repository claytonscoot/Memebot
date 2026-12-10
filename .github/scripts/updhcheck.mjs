const S='https://memebot-live-bots.onrender.com/state/';
const F=await (await fetch(S+'audit-data/funnel.json')).json();
console.log('AT',new Date(F.at).toISOString());
const H=(F.hunt||[]).filter(h=>h.ch1h>0&&h.ch24h>0).sort((a,b)=>(b.ch1h+b.ch24h)-(a.ch1h+a.ch24h));
for(const h of H) console.log('UP',JSON.stringify({coin:h.coin,mint:h.mint,hold:h.holding,conf:h.conf,ch1h:h.ch1h,ch24h:h.ch24h,sec:h.section,blocked:h.blocked,plan:h.plan&&{mc:h.plan.entryMc,goal:h.plan.targetPct,exp:h.plan.expUsd}}));
console.log('N hunt',(F.hunt||[]).length,'up both',H.length);
