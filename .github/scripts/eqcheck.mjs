const S='https://memebot-live-bots.onrender.com/state/audit-data/';
const ct=t=>new Date(t-6*3.6e6).toISOString().slice(5,16).replace('T',' ');
const j=async f=>(await fetch(S+f)).json();
const b=await j('breaker.json'); console.log('breaker',JSON.stringify(b));
const h=await j('equity.json'); const from=Date.now()-36*3.6e6;
const d=h.filter(([t])=>t>=from); let hi=d.reduce((a,x)=>x[1]>a[1]?x:a,d[0]);
console.log('readings',d.length,'max',ct(hi[0]),hi[1]);
// top 8 readings and hourly summary
console.log('top',d.slice().sort((a,b)=>b[1]-a[1]).slice(0,8).map(x=>ct(x[0])+' '+x[1]).join(' | '));
let lastH='';for(const [t,v] of d){const k=ct(t).slice(0,9);if(k!==lastH){lastH=k;console.log(ct(t),v);}}
// jumps
for(let i=1;i<d.length;i++){const a=d[i-1][1],c=d[i][1];if(Math.abs(c-a)>3)console.log('jump',ct(d[i-1][0]),a,'->',ct(d[i][0]),c);}
const w=await j('wallet.json');console.log('wallet',JSON.stringify({total:w.total,sol:w.sol,solUsd:w.solUsd,coinsUsd:w.coinsUsd,coins:w.coins?.map(c=>c.name+':'+c.usd.toFixed(2)+(c.managed?'':'(unmanaged)'))}));
