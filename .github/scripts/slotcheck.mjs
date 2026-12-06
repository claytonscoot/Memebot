const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const act=await j('bounce-data/active.json')||[];
console.log('ACTIVE',act.length);
for(const a of act){const s=await j('bounce-data/'+a.key+'.json'); const st=a.cfg?._startedAt||a.startedAt||a.at||null;
 console.log('SLOT',JSON.stringify({coin:a.cfg?.coinName||a.key,started:st?new Date(st).toISOString():null,hrs:st?+((Date.now()-st)/3.6e6).toFixed(1):null,conf:s?.confidence,upd:s?Math.round((Date.now()-(s.updated||0))/6e4):null,pos:!!s?.pos,w:(s?.waiting||'').slice(0,70)}));}
for(const f of ['si-data/si.json','job-data/job.json']){const s=await j(f);console.log('OWN',f,s?.confidence,(s?.waiting||'').slice(0,60));}
const auto=await j('auto-data/coins.json')||[]; console.log('AUTO',auto.length,JSON.stringify(auto.map(x=>[x.symbol||x.name,x.addedAt?new Date(x.addedAt).toISOString():x.at])));
const h=await j('audit-data/rotation-history.json'); const ev=Array.isArray(h)?h:(h?.events||[]);
console.log('ROT events 24h',ev.length); const c={}; for(const e of ev){c[e.kind]=(c[e.kind]||0)+1;} console.log(JSON.stringify(c));
for(const e of ev.slice(-25)) console.log(' ',new Date(e.at-6*3.6e6).toISOString().slice(5,16),e.kind,e.coin,(e.why||'').slice(0,90));
const fn=await j('audit-data/funnel.json'); console.log('FUNNEL keys',Object.keys(fn||{}).join(','));
console.log('LEVELS',JSON.stringify(fn?.levels)); console.log('WATCHLIST top',JSON.stringify((fn?.watchlist||[]).slice(0,10).map(w=>[w.coin,w.discovery,w.why?.[0]])));
