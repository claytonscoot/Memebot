// keephalf-v1 report: real sales by the keep-half lock since 07b went live, and the paper versions on closed trades.
const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const H=await j('audit-data/history.json'); const P=(H?.positions||[]).filter(p=>p.closedAt>=Date.parse('2026-12-07T12:35:00Z'));
const ct=t=>new Date(t-6*3.6e6).toISOString().slice(5,16);
console.log('CLOSED since 6:35 AM CT:',P.length);
for (const p of P) console.log(JSON.stringify({c:p.coin,o:ct(p.openedAt),x:ct(p.closedAt),in:+p.capIn.toFixed(2),pnl:+(p.pnl??0).toFixed(2),pct:+((p.pnl??0)/p.capIn*100).toFixed(1),mfe:+(p.mfePct||0).toFixed(1),why:(p.why||'').slice(0,80),ks:p.keepShadow,hit:p.keepShadowHit?Object.fromEntries(Object.entries(p.keepShadowHit).map(([k,v])=>[k,[v.peakPct,v.pct]])):null,exitPx:p.high&&p.entry?null:null,file:p.file}));
const tot={}; for (const p of P) for (const [k,v] of Object.entries(p.keepShadow||{})) tot[k]=+((tot[k]||0)+(v??0)).toFixed(2);
console.log('REAL', +P.reduce((s,p)=>s+(p.pnl||0),0).toFixed(2), 'PAPER', JSON.stringify(tot));
