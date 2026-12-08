const S = 'https://memebot-live-bots.onrender.com/state/';
const j = async u => { const r = await fetch(u); return r.ok ? r.json() : {status: r.status}; };
const F = await j(S + 'audit-data/funnel.json'), FL = await j(S + 'bounce-data/funnel-flush.json');
console.log('FLUSH', JSON.stringify(FL));
console.log('LEVELS', JSON.stringify(F.levels));
for (const h of F.hunt || []) console.log('HUNT', h.kind, h.coin, 'conf', h.conf, 'disc', h.discovery, h.holding ? 'HOLDING' : '', h.stale ? 'stale' : '', 'since', h.since ? new Date(h.since - 6 * 3.6e6).toISOString().slice(5, 16) : '');
for (const w of F.watchlist || []) console.log('WATCH', w.coin, 'disc', w.discovery, w.stale ? 'stale missing ' + (w.missing || []).join('/') : '');
for (const e of (F.events || []).slice(0, 25)) console.log('EV', new Date(e.at - 6 * 3.6e6).toISOString().slice(11, 16), e.kind, e.coin, String(e.why).slice(0, 90));
