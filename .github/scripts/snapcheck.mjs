const S='https://memebot-live-bots.onrender.com/state/';
const j=async f=>{try{const r=await fetch(S+f);return r.ok?await r.json():null;}catch{return null;}};
const act=(await j('bounce-data/active.json'))||[], auto=(await j('auto-data/coins.json'))||[];
const files=['si-data/si.json','job-data/job.json','steady-data/steady.json','lean-data/lean.json','warren-data/warren.json','stank-data/stank.json','float-data/float.json',
 ...act.map(x=>'bounce-data/'+x.key+'.json'), ...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
const seen=new Set(); let n=0;
for (const f of files) { if(seen.has(f)) continue; seen.add(f); const s=await j(f); const p=s?.pos; if(!p||!p.qty) continue; n++;
  const r=x=>x==null?null:+Number(x).toPrecision(6);
  console.log('POS '+JSON.stringify({f, coin:s.cfg?.coinName, at:p.at, entry:r(p.entry), qty:r(p.qty), capIn:r(p.capIn), cost:r(p.cost), outSoFar:r(p.outSoFar), parts:(p.parts||[]).length, adds:(p.addLog||[]).length, tranches:(p.tranches||[]).length,
   stopFloor:r(p.stopFloor), minStop:r(p.minStop), swStopPct:p.swStop?.pct??null, t4trail:p.t4trail??null, hit1:!!p.hit1, half:!!p.half, locked:!!p.locked, keepHalf:p.keepHalfLine??null, noMinLoss:!!p.noMinLoss, mom:!!p.mom, updh:!!p.updh, rules:p.rulesVersion, wk:!!p.wkStop,
   peak:r(p.peak), nowPct:s.price&&p.entry?+((s.price/p.entry-1)*100).toFixed(1):null, srvRules:s.rulesVersion??null}));
}
console.log('OPEN', n, 'files checked', seen.size);
