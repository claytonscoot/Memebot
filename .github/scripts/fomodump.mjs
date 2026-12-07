const S='https://memebot-live-bots.onrender.com/state/';
for (const f of ['audit-data/fomo2.json','audit-data/fomo.json']) {
  const F=await (await fetch(S+f)).json().catch(e=>({err:e.message}));
  const ct=t=>t?new Date(t-6*3.6e6).toISOString().slice(5,16):null;
  console.log('FILE',f,JSON.stringify({v:F.v,at:ct(F.at),scanned:F.scanned,passed:F.passed,summary:F.summary,blocks:F.blocks,err:F.err}));
  for (const c of F.closed||[]) console.log('C',JSON.stringify({s:c.symbol,m:c.mint?.slice(0,6),at:ct(c.at),out:ct(c.exitAt),min:c.heldMin,mc:c.mcap,pct:c.pct,usd:c.usd,mfe:c.mfe,mae:c.mae,at10:c.at10,why:c.why,liq:c.liq,age:c.ageHours,org:c.organic,ch5m:c.ch5m,ch1h:c.ch1h,h:c.holders,sc:c.score,half:c.half||false}));
  if(F.b){console.log('B',JSON.stringify(F.b.summary));for(const c of F.b.closed||[])console.log('BC',JSON.stringify({s:c.symbol,pct:c.pct,usd:c.usd,mfe:c.mfe,why:c.why}));}
  for (const p of Object.values(F.open||{})) console.log('O',JSON.stringify({s:p.symbol,at:ct(p.at),mc:p.mcap,now:p.lastPx?+((p.lastPx/p.entry-1)*100).toFixed(1):null,mfe:+((p.peak/p.entry-1)*100).toFixed(1),mae:+((p.low/p.entry-1)*100).toFixed(1),age:p.ageHours,org:p.organic,liq:p.liq}));
}
