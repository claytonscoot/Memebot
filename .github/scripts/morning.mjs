const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
console.log('CTL',JSON.stringify(await j('audit-data/control.json')),'BRK',JSON.stringify(await j('audit-data/breaker.json')));
const w=await j('audit-data/wallet.json'); console.log('WALLET',w?.sol,w?.solUsd,w?.coinsUsd,w?.total);
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json',...act.map(x=>'bounce-data/'+x.key+'.json'),...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
const since=Date.now()-2*3.6e6, why={};
for(const f of files){const s=await j(f); if(!s?.cfg) continue; const sup=s.info?.supply||(s.info?.mcap&&s.price?s.info.mcap/s.price:null); const mc=x=>x&&sup?'$'+(x*sup/1e6).toFixed(2)+'M':null;
 const p=s.pos; if(p?.qty){ console.log('POS',JSON.stringify({coin:s.cfg.coinName,at:new Date(p.at).toISOString(),capIn:p.capIn,out:p.outSoFar,entryMC:mc(p.entry),e0MC:mc(p.e0),nowMC:mc(s.price),peakMC:mc(p.peak),stopMC:mc(p.stopFloor),wk:p.wkStop?{mc:mc(p.wkStop.level),byLow:p.wkStop.byLow}:null,mom:!!p.mom,keep:p.mom?mc(p.entry+0.4*((p.mom.peak||p.entry)-p.entry)):null,half:p.half,locked:p.locked,hit1:!!p.hit1,adds:(p.addLog||[]).length,tr:(p.tranches||[]).map(t=>({buyMC:mc(t.px||t.entry),peakMC:mc(t.peak)})),adopted:p.adopted,rv:p.rulesVersion,ready:s.ready?.ok,waiting:s.waiting,exitPending:s.exitPending?.why}));}
 else { const w=(s.waiting||'').replace(/[0-9.$%,]+/g,'#').slice(0,60); why[w]=(why[w]||0)+1; console.log('IDLE',s.cfg.coinName,s.confidence,'upd'+Math.round((Date.now()-(s.updated||0))/60000)+'m',(s.waiting||'').slice(0,140)); } }
console.log('WHY',JSON.stringify(why));
const m=await j('audit-data/market-history.json'); if(Array.isArray(m)) console.log('MKT',JSON.stringify(m.slice(-3)));
