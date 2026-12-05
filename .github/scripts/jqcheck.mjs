const S='https://memebot-live-bots.onrender.com/state/audit-data/';
for (const f of ['jupiter-queue.json','memory.json']) { try { const t=await (await fetch(S+f)).text(); console.log(f, t.slice(0,3000)); } catch(e){console.log(f,e.message);} }
