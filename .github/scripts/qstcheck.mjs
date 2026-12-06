// Read-only: an open trade's full exit state (owner Dec 5 7:58 PM CT, QST).
const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json',...act.map(x=>'bounce-data/'+x.key+'.json'),...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
for(const f of files){const s=await j(f); if(!s?.pos?.qty) continue; const p={...s.pos}; for(const k of ['thesis','shadow','exec','ctx']) delete p[k];
 console.log('POS',f,s.cfg?.coinName,'price',s.price,'supply',s.info?.supply,'waiting',s.waiting,'exitPending',s.exitPending, JSON.stringify(p).slice(0,3500));}
