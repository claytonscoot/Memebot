const S='https://memebot-live-bots.onrender.com/state/';
const s=await (await fetch(S+'job-data/job.json')).json(); const p={...s.pos}; for(const k of ['shadow','exec']) delete p[k];
console.log('POS',JSON.stringify(p).slice(0,4000)); console.log('LOG',JSON.stringify((s.log||[]).slice(-25)).slice(0,5000));
console.log('CLOSED',JSON.stringify((s.closed||[]).slice(0,3)).slice(0,1500));
