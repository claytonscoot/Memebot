const S='https://memebot-live-bots.onrender.com/state/';
const F=await (await fetch(S+'audit-data/fomo2.json')).json().catch(e=>({err:e.message}));
console.log('FOMO2', JSON.stringify({v:F.v, at:F.at&&new Date(F.at).toISOString(), scanAt:F.scanAt&&new Date(F.scanAt).toISOString(), b:F.b?.summary, bOpen:Object.keys(F.b?.open||{}).length, scanned:F.scanned, passed:F.passed, lists:F.lists, summary:F.summary, open:Object.values(F.open||{}).map(p=>[p.symbol,Math.round(p.mcap/1e3)+'K',p.lastPx?+((p.lastPx/p.entry-1)*100).toFixed(1):null]), picks:(F.picks||[]).map(p=>[p.symbol,Math.round(p.mcap/1e3)+'K',p.ch5m,p.ageHours]), blocks:F.blocks, err:F.err}));
const h=await fetch('https://memebot-practice.onrender.com/dashboard.js').then(r=>r.text()).catch(()=> '');
console.log('DASH has fomo2:', h.includes('audit-data/fomo2.json'), 'recheck:', /Re-check/.test(h));
