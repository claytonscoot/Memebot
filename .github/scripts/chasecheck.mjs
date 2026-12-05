const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json','steady-data/steady.json','lean-data/lean.json','warren-data/warren.json','stank-data/stank.json','float-data/float.json',
 ...act.map(x=>'bounce-data/'+x.key+'.json'), ...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
const mh=await j('audit-data/market-history.json')||[];
console.log('MH', mh.length, mh[0]?.at, mh[mh.length-1]?.at);
console.log('MHDATA', JSON.stringify(mh.map(x=>[x.at,x.med1h,x.up1h])));
let nf=0, nr=0;
for (const f of files) { const s=await j(f); if(!s) continue; nf++;
  for (const r of s.rejects||[]) { nr++; if(!/chasing/.test(r.why||'')) continue;
    console.log('REJ', JSON.stringify({f, coin:s.cfg?.coinName, at:r.at, why:r.why, done:r.done, result:r.result, endPct:r.endPct, cat:r.cat, keys:Object.keys(r)})); } }
console.log('files', nf, 'rejects', nr);
