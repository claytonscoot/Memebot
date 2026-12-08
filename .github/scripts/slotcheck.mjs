const S='https://memebot-live-bots.onrender.com/state/';
const m=await (await fetch(S+'audit-data/memory.json')).json();
console.log(JSON.stringify({level:m.level,state:m.state,bots:m.bots,running:m.running,holding:m.holding,idlePaused:m.idlePaused,idleRunning:m.idleRunning,idleCap:m.idleCap,startQueue:m.startQueue,cont:m.container?.workingSetMiB,limits:m.limits}).slice(0,2500));
const idx=await (await fetch(S)).json().catch(()=>null); if(idx){const ks=Object.keys(idx).filter(k=>/^(bounce|auto)-data\//.test(k)); console.log('files',ks.length);}
for (const f of ['bounce-data/BTC.json']) {}
