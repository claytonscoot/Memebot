const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const w=await j('audit-data/wallet.json'); console.log('WALLET',JSON.stringify({at:w?.at&&new Date(w.at).toISOString(),sol:w?.sol,solPrice:w?.solPrice,solUsd:w?.solUsd,coinsUsd:w?.coinsUsd,total:w?.total,unmanaged:w?.unmanaged}));
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json',...act.map(x=>'bounce-data/'+x.key+'.json'),...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
const since=Date.now()-4*3.6e6;
for(const f of files){const s=await j(f); if(!s) continue; const L=(s.log||[]).filter(x=>x[0]>=since&&/cash|balance|SOL|afford|too small|Not enough|keep/i.test(x[1])).slice(0,3);
 if(L.length||s.pos) console.log('BOT',s.cfg?.coinName,'cashView',s.cash,s.walletUsd,JSON.stringify(L).slice(0,600));}
const c=await j('audit-data/control.json'); console.log('CTL',JSON.stringify(c));
