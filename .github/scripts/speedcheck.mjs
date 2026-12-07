const S='https://memebot-live-bots.onrender.com/state/';
const j=async f=>{try{return await (await fetch(S+f)).json()}catch(e){return null}};
const m=await j('audit-data/memory.json'); console.log('cpu',JSON.stringify(m?.cpu), 'rss',m?.rssMb);
const per=(m?.perThread||m?.threads||m?.per||[]); console.log('perKeys',Object.keys(m||{}).join(','));
const P=Array.isArray(per)?per:[]; console.log('threads',P.length, JSON.stringify(P.slice(0,3)).slice(0,900));
const q=await j('audit-data/jupiter-queue.json'); console.log('jupq',JSON.stringify(q).slice(0,2500));
const h=await j('audit-data/history.json'); const cut=Date.now()-48*3.6e6;
const T=(h?.trades||[]).filter(t=>t.at>cut&&t.timing); console.log('sells48h',T.length);
for(const t of T) console.log(new Date(t.at-6*3.6e6).toISOString().slice(5,16),t.coin,'total',t.timing.totalMs,'trig->quote',t.timing.triggerToQuoteMs,'429s',t.timing.rateLimited,'slip',t.slipVsTriggerPct?.toFixed(2),(t.why||'').slice(0,40));
for (const f of ['auto-data/CM65K38b.json','bounce-data/9BB6NFEc.json','bounce-data/AUuCEHQ7.json']) { const s=await j(f); console.log(f,'updatedAgo',s?Math.round((Date.now()-s.updated)/1000)+'s':null,'priceAt',s?.priceAt?Math.round((Date.now()-s.priceAt)/1000)+'s':'', 'perf',JSON.stringify(s?.perf||null).slice(0,300)); }
