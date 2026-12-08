const S = 'https://memebot-live-bots.onrender.com/state/';
const MH = await (await fetch(S + 'audit-data/market-history.json')).json();
const at = t => { let m = null; for (const x of MH) { if (x.at <= t) m = x; else break; } const w = MH.filter(x => x.at <= t && x.at > t - 864e5 && x.up1h != null); return {hour: m?.up1h, day: +(w.reduce((a, x) => a + x.up1h, 0) / w.length).toFixed(3)}; };
for (const [c, t] of [['mihao', '2026-12-08T02:14:12Z'], ['STONK', '2026-12-08T12:20:27Z']]) console.log(c, JSON.stringify(at(Date.parse(t))));
// hourly readings over the last 12 h, every 30 min
for (let t = Date.now() - 12 * 3.6e6; t <= Date.now(); t += 30 * 60e3) { const r = at(t); console.log(new Date(t).toISOString().slice(11, 16), r.hour, r.day); }
for (const f of ['bounce-data/6GmAFSYs.json', 'bounce-data/4CxjZyMN.json']) { const s = await (await fetch(S + f)).json(); const p = s.pos || {}; console.log(f, s.cfg?.coinName, 'entry', p.entry, 'price', s.price, 'pct', p.entry ? ((s.price / p.entry - 1) * 100).toFixed(1) : null, 'capIn', p.capIn, 'conf', s.confidence, 'ctx', JSON.stringify(p.ctx || {}).slice(0, 600)); }
