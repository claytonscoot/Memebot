const S='https://memebot-live-bots.onrender.com/state/';
const m=await (await fetch(S+'audit-data/memory.json')).json(); console.log('kv',JSON.stringify(m.kvStore||null).slice(0,800)); console.log('mem',JSON.stringify({rss:m.rssMb,c:m.container,lvl:m.level,bots:m.bots,slots:m.slots}).slice(0,800));
for (const f of ['audit-data/history.json','audit-data/wallet.json']) { const t=await (await fetch(S+f)).text(); console.log(f,(t.length/1024).toFixed(0)+' KB'); }
const d=await (await fetch('https://memebot-practice.onrender.com/dashboard.js')).text(); console.log('dashboard.js',(d.length/1024).toFixed(0)+' KB');
