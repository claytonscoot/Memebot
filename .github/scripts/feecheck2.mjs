const S='https://memebot-live-bots.onrender.com/state/';
const h=await (await fetch(S+'audit-data/history.json')).json();
const cut=Date.parse('2026-12-07T12:00:00Z');
for (const t of h.trades.filter(t=>t.at>cut)) console.log('trade',JSON.stringify(t));
for (const p of (h.positions||[]).filter(p=>(p.closedAt||0)>cut)) { const o={...p}; for (const k of Object.keys(o)) if (typeof o[k]==='object'&&o[k]&&JSON.stringify(o[k]).length>600) o[k]='[big '+JSON.stringify(o[k]).length+']'; console.log('pos',JSON.stringify(o)); }
console.log('posKeys', Object.keys((h.positions||[])[0]||{}));
