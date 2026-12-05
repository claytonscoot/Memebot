const S='https://memebot-live-bots.onrender.com/state/decisions/';
const names=['job-data-job','si-data-si','auto-data-65iH8k73','auto-data-CM65K38b','bounce-data-8x5VqbHA','bounce-data-GJAFwWjJ'];
for (const n of names) for (const d of ['2026-12-04','2026-12-05']) { try { const r=await fetch(S+n+'-'+d+'.json'); if(!r.ok){console.log(n,d,r.status);continue;} const t=await r.text();
 const j=JSON.parse(t); const arr=Array.isArray(j)?j:(j.items||j.d||Object.values(j)); const hits=JSON.stringify(arr).match(/.{0,50}ltp[_a-z]*.{0,600}/g)||[]; console.log(n,d,'ltp hits',hits.length); for(const h of hits.slice(0,6)) console.log('  ',h); } catch(e){console.log(n,d,e.message);} }
