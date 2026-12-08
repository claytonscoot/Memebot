const B = 'https://memebot-live-bots.onrender.com/state/';
const t = async p => { try { const r = await fetch(B + p); return r.ok ? r.text() : ''; } catch (e) { return ''; } };
const m = JSON.parse(await t('audit-data/memory.json') || '{}');
const { perThread, ...rest } = m; console.log(JSON.stringify(rest).slice(0, 2500));
const per = perThread || []; console.log('threads', per.length, 'avgTotalMb', (per.reduce((a, x) => a + x.totalMb, 0) / (per.length || 1)).toFixed(1));
console.log('fomo2.json bytes', (await t('audit-data/fomo2.json')).length);
