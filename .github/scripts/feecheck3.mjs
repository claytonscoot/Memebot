const D='https://memebot-practice.onrender.com/dashboard.js';
for (let i=0;i<20;i++){ const t=await (await fetch(D+'?t='+Date.now())).text(); if (t.includes('fees-v1')) { console.log('dashboard has fees-v1 after',i*15,'s'); break; } await new Promise(r=>setTimeout(r,15000)); }
const S='https://memebot-live-bots.onrender.com/state/';
const s=await (await fetch(S+'auto-data/CM65K38b.json')).json(); console.log('pois updated', new Date(s.updated).toISOString(), (s.log||[]).slice(-3).map(x=>String(x[1]).slice(0,100)));
