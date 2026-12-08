const B = 'https://memebot-live-bots.onrender.com/state/';
const j = async p => { try { const r = await fetch(B + p); return r.ok ? r.json() : null; } catch (e) { return null; } };
const F = await j('audit-data/funnel.json'), A = await j('bounce-data/active.json'), au = await j('auto-data/coins.json');
console.log('active bounce configs', A?.length, 'auto', au?.length);
console.log('parked', F?.pool?.parked?.length, 'threadsRunning', F?.pool?.threadsRunning);
for (const p of F?.pool?.parked || []) console.log(' P', p.coin, p.discovery, p.status, p.why);
const now = Date.now(); let fresh = 0, stale = [], small = [];
for (const a of A || []) { const s = await j('bounce-data/' + a.key + '.json'); if (!s) { stale.push(a.symbol + ':nofile'); continue; }
  const mc = s.info?.mcap; const age = Math.round((now - (s.updated || 0)) / 60e3);
  if (age < 15) { fresh++; if (mc > 0 && mc < 1e6) small.push(a.symbol); } else stale.push(a.symbol + ':' + age + 'm' + (s.pos ? ':POS' : '')); }
console.log('fresh', fresh, 'stale', stale.join(' '), 'small', small.join(' '));
console.log('mem', JSON.stringify(F?.mem || F?.memory || null));
