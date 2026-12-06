const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const fn=await j('audit-data/funnel.json');
for(const h of fn?.hunt||[]) console.log('HUNT',JSON.stringify([h.coin,h.kind,h.section,h.conf,h.stale?'STALE':'',h.discovery,(h.blocked||'').slice(0,90)]));
const auto=await j('auto-data/coins.json')||[]; for(const a of auto){const s=await j('auto-data/'+a.mint.slice(0,8)+'.json'); console.log('AUTO',a.symbol||a.name,a.mint.slice(0,8),s?.confidence,s?Math.round((Date.now()-(s.updated||0))/6e4)+'m':'nofile',s?.info?.mcap?Math.round(s.info.mcap/1e3)+'K':'', s?.info?.liq?Math.round(s.info.liq/1e3)+'K liq':'',(s?.waiting||'').slice(0,80));}
const m=await j('audit-data/memory.json'); console.log('BOTS',m?.running,m?.bots);
