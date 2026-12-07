const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const f=await j('audit-data/fomo.json');
console.log('FOMO', f ? JSON.stringify({at:new Date(f.at).toISOString(),picks:(f.picks||[]).map(p=>[p.symbol,p.score,Math.round((p.mcap||0)/1e3)+'K']),open:Object.values(f.open||{}).map(p=>p.symbol),summary:f.summary}) : 'missing');
try{const r=await fetch(S+'audit-data/fomo.json'); console.log('CORS', r.headers.get('access-control-allow-origin'), r.status);}catch(e){}
try{const h=await (await fetch('https://memebot-practice.onrender.com/dashboard.js')).text(); console.log('DASHJS loadFomo', h.includes('async function loadFomo'), 'call', h.includes('loadFomo();'), h.length);}catch(e){console.log('DASH err',e.message);}
try{const r=await fetch('https://memebot-practice.onrender.com/dashboard.js'); console.log('CACHE', r.headers.get('cache-control'), r.headers.get('etag'));}catch(e){}
const s=await j('bounce-data/2j5SaS7x.json'); console.log('CLAUDIA ready', JSON.stringify(s?.ready), 'pos at', s?.pos && new Date(s.pos.at).toISOString(), 'thesis', JSON.stringify(s?.pos?.thesis && {cls:s.pos.thesis.cls,hold:s.pos.thesis.expectedHold}));
