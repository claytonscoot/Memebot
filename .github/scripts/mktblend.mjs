// Read-only replay (owner Dec 8 "Yes"): does a day+hour market read separate good and bad buys better than hour only?
const S = 'https://memebot-live-bots.onrender.com/state/';
const H = await (await fetch(S + 'audit-data/history.json')).json(), MH = await (await fetch(S + 'audit-data/market-history.json')).json();
const hourAt = t => { let m = null; for (const x of MH) { if (x.at <= t) m = x; else break; } return m && t - m.at < 30 * 60e3 ? m.up1h : null; };
const dayAt = t => { const w = MH.filter(x => x.at <= t && x.at > t - 864e5 && x.up1h != null); return w.length >= 200 ? w.reduce((a, x) => a + x.up1h, 0) / w.length : null; };
const P = (H.positions || []).filter(p => p.openedAt && p.capIn && p.closedAt).map(p => ({coin: p.coin, at: p.openedAt, pct: p.pnl / p.capIn * 100, usd: p.pnl, h: hourAt(p.openedAt), d: dayAt(p.openedAt)})).filter(p => p.h != null && p.d != null);
console.log('trades with both readings', P.length, 'of', (H.positions || []).length);
const stat = a => a.length ? `n ${a.length} win ${Math.round(a.filter(x => x.usd > 0).length / a.length * 100)}% avg ${(a.reduce((s, x) => s + x.pct, 0) / a.length).toFixed(1)}% total $${a.reduce((s, x) => s + x.usd, 0).toFixed(2)}` : 'n 0';
const F = [['hour only', p => p.h], ['day only', p => p.d], ['blend 0.5', p => 0.5 * p.d + 0.5 * p.h], ['blend 0.6', p => 0.6 * p.d + 0.4 * p.h], ['blend 0.7', p => 0.7 * p.d + 0.3 * p.h]];
for (const [name, f] of F) for (const cut of [0.4, 0.5]) {
  const ok = P.filter(p => f(p) >= cut), bad = P.filter(p => f(p) < cut);
  console.log(`${name} cut ${cut}: OK [${stat(ok)}] | DOWN [${stat(bad)}]`);
}
const rank = a => { const s = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]); const r = Array(a.length); s.forEach(([, i], k) => { r[i] = k; }); return r; };
const spear = (a, b) => { const ra = rank(a), rb = rank(b), n = a.length, m = (n - 1) / 2; let num = 0, da = 0, db = 0; for (let i = 0; i < n; i++) { num += (ra[i] - m) * (rb[i] - m); da += (ra[i] - m) ** 2; db += (rb[i] - m) ** 2; } return num / Math.sqrt(da * db); };
for (const [name, f] of F) console.log('rank corr with result', name, spear(P.map(f), P.map(p => p.pct)).toFixed(3));
console.log('day breadth now (24h avg of hourly)', dayAt(Date.now())?.toFixed(3), 'hour now', MH[MH.length - 1].up1h);
