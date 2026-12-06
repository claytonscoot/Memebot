// Read-only: what the dashboard should show vs raw server data (owner Dec 6 10:15 AM CT).
const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const w=await j('audit-data/wallet.json'); console.log('WALLET',JSON.stringify({sol:w?.sol,solUsd:w?.solUsd,coinsUsd:w?.coinsUsd,total:w?.total,coins:(w?.coins||[]).map(c=>[c.name||c.symbol,+(c.usd||0).toFixed(2)])}));
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json','steady-data/steady.json',...act.map(x=>'bounce-data/'+x.key+'.json'),...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
for(const f of files){const s=await j(f); const p=s?.pos; if(!p?.qty) continue; const sup=s.info?.supply; const mc=x=>x&&sup?+(x*sup/1e6).toFixed(2):null;
 const val=p.value??p.cost, capIn=p.capIn??p.cost, pnl=val+(p.outSoFar||0)-capIn; const live=p.qty*s.price;
 console.log('POS',JSON.stringify({coin:s.cfg.coinName,capIn:+capIn.toFixed(2),value:+val.toFixed(2),qtyXprice:+live.toFixed(2),out:+(p.outSoFar||0).toFixed(2),pnl:+pnl.toFixed(2),pct:+(pnl/capIn*100).toFixed(1),buyMC:mc(p.adopted&&!p.costUnknown?capIn/p.qty:p.entry),nowMC:mc(s.price),priceVsBuyPct:+((s.price/(p.adopted?capIn/p.qty:p.entry)-1)*100).toFixed(1),upd:Math.round((Date.now()-(s.updated||0))/1000),ready:s.ready?.ok,rv:p.rulesVersion}));}
const H=await j('audit-data/history.json'); const d0=Date.parse('2026-12-06T06:00:00Z'); const T=(H?.trades||[]).filter(t=>t.at>=d0);
console.log('SALES TODAY',T.length,'sum',T.reduce((a,t)=>a+(t.pnl||0),0).toFixed(2)); for(const t of T) console.log(' ',new Date(t.at-6*3.6e6).toISOString().slice(11,16),t.coin,(t.pnl??0).toFixed(2),t.cost?.toFixed(2),(t.why||'').slice(0,60));
console.log('CONTROL',JSON.stringify(await j('audit-data/control.json')));
const b=await j('audit-data/breaker.json'); console.log('BREAKER',JSON.stringify({status:b?.status,cur:b?.current,ref:b?.reference,decl:b?.declinePct}));
const st=await j('job-data/job.json'); console.log('RULES',st?.rulesVersion||st?.pos?.rulesVersion, 'job upd s', Math.round((Date.now()-(st?.updated||0))/1000));
try{const r=await fetch('https://memebot-live-bots.onrender.com/');console.log('HEALTH',r.status,(await r.text()).slice(0,600));}catch(e){console.log('HEALTH err',e.message);}
