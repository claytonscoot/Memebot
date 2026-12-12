const S='https://memebot-live-bots.onrender.com/state/bounce-data/5z3EqYQo.json';
const r=await fetch(S); const s=await r.json(); const p=s.pos||{};
const mc=x=>s.info&&s.info.supply?Math.round(x*s.info.supply):null;
console.log(JSON.stringify({price:s.price, mcap:s.mcap, entry:p.entry, cost:p.cost, qty:p.qty, peak:p.peak, low:p.low, ownerPlan:p.ownerPlan, worth:p.qty*s.price, pnl:p.qty*s.price-p.cost, at:s.priceAt}));
const j=await (await fetch('https://lite-api.jup.ag/price/v3?ids=5z3EqYQo9HiCEs3R84RCDMu2n7anpDMxRhdK8PSWmrRC')).json().catch(()=>null); console.log(JSON.stringify(j));
