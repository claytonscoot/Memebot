const S='https://memebot-live-bots.onrender.com/state/';
const s=await (await fetch(S+'lean-data/lean.json')).json();
const c=(s.closed||[]).slice(-1)[0];console.log('CLOSED',JSON.stringify(c&&{pnl:c.pnl,why:c.why,at:c.at,entry:c.entry,exit:c.exit,high:c.high,cost:c.cost}));
if(c){const e=c.entry;for(const [t,p] of (s.hist||[]).filter(x=>x[0]>=c.at-25*60e3))console.log('H',new Date(t-6*3600e3).toISOString().slice(11,19),((p/e-1)*100).toFixed(1));}
console.log('LOG',JSON.stringify((s.log||[]).slice(0,25)).slice(0,4000));
