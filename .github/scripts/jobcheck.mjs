const S='https://memebot-live-bots.onrender.com/state/';
const s=await (await fetch(S+'job-data/job.json')).json(); const p={...s.pos}; for(const k of ['shadow','exec']) delete p[k];
console.log('POS',JSON.stringify(p).slice(0,4000)); console.log('LOG',JSON.stringify((s.log||[]).filter(x=>x[0]>Date.now()-3*3.6e6).slice(-60)).slice(0,5000));
const D=(s.decisions||[]).filter(d=>(d.at||d.t||0)>Date.now()-3*3.6e6); console.log('DEC',JSON.stringify(D).slice(0,3000));
