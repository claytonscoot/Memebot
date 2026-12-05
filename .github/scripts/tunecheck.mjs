const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json','steady-data/steady.json','lean-data/lean.json','warren-data/warren.json','stank-data/stank.json','float-data/float.json',
 ...act.map(x=>'bounce-data/'+x.key+'.json'), ...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
const H=await j('audit-data/history.json'); const since=Date.now()-36*3.6e6;
const losses=(H?.trades||[]).filter(t=>t.at>=since&&t.pnl<0); console.log('LOSSES', JSON.stringify(losses.map(t=>[t.coin,t.at,t.pnl,t.why&&t.why.slice(0,50)])));
const buys=(H?.positions||[]).filter(p=>p.openedAt>=since); console.log('POSITIONS', JSON.stringify(buys.map(p=>[p.coin,p.openedAt,p.closedAt,p.pnl,p.mom??null])));
for (const f of files) { const s=await j(f); if(!s) continue;
  const tl=(s.tuneLog||[]).filter(x=>x.at>=since), rv=(s.reviews||[]).filter(r=>r.at>=since);
  if(!tl.length&&!rv.length) continue;
  console.log('COIN', s.cfg?.coinName, f, JSON.stringify({tune:s.tune, tuneLog:tl.map(x=>[x.at,x.key,x.from,x.to,x.why]), reviews:rv.map(r=>[r.at,r.done,r.kind,r.fix,r.text&&r.text.slice(0,120)])})); }
