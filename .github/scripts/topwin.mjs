const S='https://memebot-live-bots.onrender.com/state/';
const j=async u=>{try{const r=await fetch(S+u);return r.ok?await r.json():null;}catch(e){return null;}};
const H=await j('audit-data/history.json'); const T=(H?.trades||[]).filter(t=>!t.costUnknown).sort((a,b)=>(b.pnl||0)-(a.pnl||0));
const sup={}; const sp=async f=>{if(sup[f]!==undefined)return sup[f]; const s=await j(f.replace(/^.*?(\w+-data\/)/,'$1')); return sup[f]=s?.info?.supply||null;};
console.log('n',H?.n,'pnl',H?.pnl);
for(const t of T.slice(0,5)){const s=await sp(t.file||''); const mc=x=>s&&x?'$'+(x*s/1e6).toFixed(2)+'M':x; console.log('T',t.coin,(t.pnl).toFixed(2),'cost',(t.cost||0).toFixed(2),'pct',((t.pnl/t.cost)*100).toFixed(1),mc(t.entry),mc(t.exit),new Date(t.at-6*3.6e6).toISOString().slice(5,16),(t.why||'').slice(0,60),t.file);}
const P=(H?.positions||[]).sort((a,b)=>b.pnl-a.pnl).slice(0,3); for(const p of P) console.log('P',p.coin,p.pnl.toFixed(2),p.capIn.toFixed(2),new Date(p.closedAt-6*3.6e6).toISOString().slice(5,16));
