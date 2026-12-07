const S='https://memebot-live-bots.onrender.com/state/';
const A=await (await fetch(S+'audit-data/audit.json')).json();
const p=A.solPriceNow; let X=0,D=0; for(const d of A.deposits){X+=d.dSol*(d.solPrice||p);D+=d.dSol; console.log(new Date(d.at-6*3.6e6).toISOString().slice(0,16),d.dSol,d.solPrice);}
console.log('totalSol',D.toFixed(4),'usdAtDeposit',X.toFixed(2),'solNow',p);
const s=await (await fetch(S+'audit-data/wallet-snapshot.json')).json().catch(()=>null); console.log('snap',JSON.stringify(s&&{total:s.totalUsd??s.total,sol:s.solUsd,coins:s.coinsUsd}));
