const S='https://memebot-live-bots.onrender.com/state/';
const s=await (await fetch(S+'auto-data/7SL2VnfY.json')).json();
console.log('KEYS',Object.keys(s).join(','));
const t0=Date.parse('2026-12-10T03:59:00Z'),t1=Date.parse('2026-12-10T04:19:00Z');
for (const k of Object.keys(s)) { const v=s[k]; if(!Array.isArray(v)) continue;
  const rows=v.filter(x=>{const t=Array.isArray(x)?x[0]:(x?.at??x?.t??x?.time); return typeof t==='number'&&t>=t0&&t<=t1;});
  if(rows.length) { console.log('ARR',k,rows.length); for(const x of rows.slice(0,400)) console.log(k,JSON.stringify(x).slice(0,400)); } }
console.log('TRADES',JSON.stringify((s.trades||s.history||[]).slice(-2)).slice(0,3000));
