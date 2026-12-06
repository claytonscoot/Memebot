const S='https://memebot-live-bots.onrender.com/state/';
const H=await (await fetch(S+'audit-data/history.json')).json();
for(const t of H.trades.sort((a,b)=>b.at-a.at).slice(0,3)) console.log(JSON.stringify({coin:t.coin,at:new Date(t.at).toISOString(),pnl:t.pnl,cost:t.cost,out:t.out,why:t.why,entry:t.entry,exit:t.exit,fill:t.fill,slip:t.slipVsTriggerPct,timing:t.timing,sig:t.sig}));
const z=await (await fetch(S+'bounce-data/8x5VqbHA.json')).json(); console.log(JSON.stringify((z.log||[]).slice(-8)).slice(0,2500)); console.log('supply',z.info?.supply);
