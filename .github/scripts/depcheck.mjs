const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const a=await j('audit-data/audit.json'); const w=await j('audit-data/wallet.json');
console.log('AUDIT', JSON.stringify({at:a?.at, deposits:(a?.deposits||[]).slice(-6), solNow:a?.solNow, solPriceNow:a?.solPriceNow}));
console.log('WALLET', JSON.stringify(w&&{at:w.at,sol:w.sol,solUsd:w.solUsd,coinsUsd:w.coinsUsd,total:w.total}));
for (const f of ['job-data/job.json','si-data/si.json']) { const s=await j(f); console.log('BOT', f, JSON.stringify(s&&{walletUsd:s.walletUsd, walletTotalUsd:s.walletTotalUsd, breaker:s.breaker||s.kill||null, cash:s.cash})); }
const st=await j('server.json')||await j('status.json'); console.log('SERVER', JSON.stringify(st).slice(0,800));
