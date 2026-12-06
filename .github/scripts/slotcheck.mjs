const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const h=await j('audit-data/rotation-history.json'); const ev=(Array.isArray(h)?h:(h?.events||[])).slice().sort((a,b)=>b.at-a.at);
console.log('ROT newest');for(const e of ev.slice(0,30)) console.log(' ',new Date(e.at-6*3.6e6).toISOString().slice(5,16),e.kind,e.coin,(e.why||'').slice(0,100));
const byHr={};for(const e of ev){const k=new Date(e.at-6*3.6e6).toISOString().slice(5,13);byHr[k]=(byHr[k]||0)+(e.kind==='promoted'?1:0);}console.log('PROMOS/hr CT',JSON.stringify(byHr));
const fn=await j('audit-data/funnel.json');
console.log('HUNT',JSON.stringify((fn?.hunt||[]).map(x=>[x.coin,x.kind,x.conf,x.holding?'H':'',x.stale?'stale':'',x.discovery??x.score])));
const act=await j('bounce-data/active.json')||[]; console.log('ACT0',JSON.stringify(act[0]).slice(0,400));
