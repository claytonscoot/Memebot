const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json','steady-data/steady.json','lean-data/lean.json','warren-data/warren.json','stank-data/stank.json','float-data/float.json',
 ...act.map(x=>'bounce-data/'+x.key+'.json'), ...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
const since=Date.now()-2*3.6e6; let buys=0;
for (const f of files) { const s=await j(f); if(!s||!s.cfg) continue;
  const rj=(s.rejects||[]).filter(r=>r.at>=since).map(r=>r.why||r.cat);
  const mc=s.info?.mcap ?? (s.price&&s.info?.supply? s.price*s.info.supply:null);
  console.log('BOT', JSON.stringify({coin:s.cfg.coinName, upd:Math.round((Date.now()-(s.updated||0))/60e3), pos:!!s.pos, conf:s.confidence, mc:mc?Math.round(mc/1e5)/10:null, waiting:(s.waiting||'').slice(0,170), mom:s.momSig?.why?.slice(0,80)||null, rej2h:rj.length, rejTop:Object.entries(rj.reduce((a,w)=>{const k=String(w).replace(/[\d.]+/g,'#').slice(0,70);a[k]=(a[k]||0)+1;return a;},{})).sort((a,b)=>b[1]-a[1]).slice(0,3), market:s.market?{up:Math.round((s.market.up1h||0)*100),med:s.market.med1h,n:s.market.n}:null, lossLock:s.lossLock||null, paused:s.paused||null})); }
const ctl=await j('audit-data/control.json'), br=await j('audit-data/breaker.json'); console.log('CTL', JSON.stringify(ctl), 'BREAKER', JSON.stringify(br));
