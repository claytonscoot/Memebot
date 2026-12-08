const S='https://memebot-live-bots.onrender.com/state/';
for (let i=0;i<20;i++){ const F=await (await fetch(S+'audit-data/fomo2.json')).json(); if (F.v==='fomo-paper-v2.6' && F.scanned) { console.log(JSON.stringify({v:F.v,scanned:F.scanned,passed:F.passed,lists:F.lists})); break; } await new Promise(r=>setTimeout(r,20000)); }
