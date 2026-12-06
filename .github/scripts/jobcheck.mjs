const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const s=await j('job-data/job.json'); const sup=s?.info?.supply; const mc=x=>x&&sup?'$'+(x*sup/1e6).toFixed(2)+'M':x;
console.log('TUNE',JSON.stringify(s?.tune));
console.log('REVIEWS',JSON.stringify((s?.reviews||[]).slice(-3).map(r=>({...r,entry:mc(r.entry),exit:mc(r.exit),lowIn:mc(r.lowIn),highIn:mc(r.highIn)}))));
const c=(s?.closed||[]).slice(-2); console.log('CLOSED',JSON.stringify(c.map(t=>({...t,entry:mc(t.entry),exit:mc(t.exit)}))));
console.log('POSNS',JSON.stringify((s?.positions||[]).slice(-1)).slice(0,1500));
console.log('NOW',mc(s?.price),s?.confidence,(s?.waiting||'').slice(0,150));
console.log('LOG',JSON.stringify((s?.log||[]).slice(-15)).slice(0,3000));
