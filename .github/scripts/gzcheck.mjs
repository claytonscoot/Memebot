const u = 'https://memebot-live-bots.onrender.com/state/audit-data/history.json';
const r = await fetch(u, {headers: {'accept-encoding': 'gzip'}});
const t = await r.text(); console.log('status', r.status, 'encoding', r.headers.get('content-encoding'), 'len decoded', t.length, 'json ok', (() => { try { JSON.parse(t); return true; } catch (e) { return false; } })());
