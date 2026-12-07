const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const f=await j('audit-data/fomo.json');
console.log('FOMO', f ? JSON.stringify({at:new Date(f.at).toISOString(),picks:(f.picks||[]).map(p=>[p.symbol,p.score,Math.round((p.mcap||0)/1e3)+'K']),open:Object.values(f.open||{}).map(p=>p.symbol),summary:f.summary}) : 'missing');
const act=await j('bounce-data/active.json')||[], auto=await j('auto-data/coins.json')||[];
const files=['si-data/si.json','job-data/job.json',...act.map(x=>'bounce-data/'+x.key+'.json'),...auto.map(x=>'auto-data/'+x.mint.slice(0,8)+'.json')];
for(const fl of files){const s=await j(fl); if(s?.pos?.qty) console.log('POS',s.cfg.coinName,'ready',s.ready?.ok,'upd',Math.round((Date.now()-(s.updated||0))/1000)+'s');}
const w=await j('audit-data/wallet.json'); console.log('WALLET',w?.total);
try{const h=await (await fetch('https://memebot-practice.onrender.com/dashboard.html')).text(); console.log('DASH fomoFold', h.includes('fomoFold'));}catch(e){console.log('DASH err',e.message);}
