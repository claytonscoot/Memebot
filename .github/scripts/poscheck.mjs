const S='https://memebot-live-bots.onrender.com/state/';
const act=await (await fetch(S+'bounce-data/active.json')).json().catch(()=>[]);
const auto=await (await fetch(S+'auto-data/coins.json')).json().catch(()=>[]);
const files=['si-data/si.json','job-data/job.json','steady-data/steady.json','lean-data/lean.json','warren-data/warren.json','stank-data/stank.json','float-data/float.json',
 ...act.map(x=>'bounce-data/'+x.key+'.json'), ...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
for (const f of files) { try { const r=await fetch(S+f); if(!r.ok) continue; const s=await r.json(); const p=s.pos; if(!p||!p.qty) continue;
 const sup = s.info?.supply || (s.info?.mcap&&s.price? s.info.mcap/s.price:null); const mc=x=>x&&sup?'$'+(x*sup/1e6).toFixed(2)+'M':String(x);
 const val=p.qty*s.price, whole=val+(p.outSoFar||0)-(p.capIn??p.cost);
 console.log(JSON.stringify({f, coin:s.cfg?.coinName, at:new Date(p.at).toISOString(), entryMC:mc(p.entry), nowMC:mc(s.price), pct:((s.price/p.entry-1)*100).toFixed(1), val:val.toFixed(2), whole:whole.toFixed(2), capIn:p.capIn, stopFloor:mc(p.stopFloor), minStop:mc(p.minStop), stopPct:p.stopFloor?((p.stopFloor/p.entry-1)*100).toFixed(1):null, swStop:p.swStop, hit1:!!p.hit1, hi:mc(p.hi), tp1done:!!(p.parts||[]).length, tp1:p.tp1??p.plan?.tp1, trail:p.trailPct??p.plan?.trail, lock:p.lockFrom??p.plan?.lock, bounce:p.bounce?{stop:mc(p.bounce.stop),res:mc(p.bounce.res||p.bounce.resistance)}:null, mom:!!p.mom, ready:s.readiness||s.ready||s.dryRun||null, waiting:s.waiting, exitPlan:s.exitPlan||p.exitPlan||null, softRug:p.softRugSince||0, recheck:p.recheck||null}).slice(0,1500)); } catch(e){ console.log(f,e.message);} }
