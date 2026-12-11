// Read-only replay (owner Dec 10 8:16 PM CT): add 6h and 12h breadth averages to the market score?
const S = 'https://memebot-live-bots.onrender.com/state/';
const H = await (await fetch(S + 'audit-data/history.json')).json(), MH = await (await fetch(S + 'audit-data/market-history.json')).json();
const hourAt = t => { let m = null; for (const x of MH) { if (x.at <= t) m = x; else break; } return m && t - m.at < 30 * 60e3 ? m.up1h : null; };
const avgAt = (t, hrs, minN) => { const w = MH.filter(x => x.at <= t && x.at > t - hrs * 3.6e6 && x.up1h != null); return w.length >= minN ? w.reduce((a, x) => a + x.up1h, 0) / w.length : null; };
const P = (H.positions || []).filter(p => p.openedAt && p.capIn && p.closedAt).map(p => ({at: p.openedAt, pct: p.pnl / p.capIn * 100, usd: p.pnl, h: hourAt(p.openedAt), h6: avgAt(p.openedAt, 6, 40), h12: avgAt(p.openedAt, 12, 80), d: avgAt(p.openedAt, 24, 200)})).filter(p => p.h != null && p.d != null && p.h6 != null && p.h12 != null);
console.log('trades with all readings', P.length, 'of', (H.positions || []).length, 'market readings', MH.length);
const stat = a => a.length ? `n ${a.length} win ${Math.round(a.filter(x => x.usd > 0).length / a.length * 100)}% total $${a.reduce((s, x) => s + x.usd, 0).toFixed(2)}` : 'n 0';
const F = [['live 0.7d+0.3h', p => 0.7 * p.d + 0.3 * p.h], ['6h only', p => p.h6], ['12h only', p => p.h12], ['0.4d+0.2x12h+0.2x6h+0.2h', p => 0.4 * p.d + 0.2 * p.h12 + 0.2 * p.h6 + 0.2 * p.h], ['0.25 each', p => 0.25 * (p.d + p.h12 + p.h6 + p.h)], ['0.5d+0.2x12h+0.2x6h+0.1h', p => 0.5 * p.d + 0.2 * p.h12 + 0.2 * p.h6 + 0.1 * p.h], ['0.3x12h+0.4x6h+0.3h', p => 0.3 * p.h12 + 0.4 * p.h6 + 0.3 * p.h]];
const rank = a => { const s = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]); const r = Array(a.length); s.forEach(([, i], k) => { r[i] = k; }); return r; };
const spear = (a, b) => { const ra = rank(a), rb = rank(b), n = a.length, m = (n - 1) / 2; let num = 0, da = 0, db = 0; for (let i = 0; i < n; i++) { num += (ra[i] - m) * (rb[i] - m); da += (ra[i] - m) ** 2; db += (rb[i] - m) ** 2; } return num / Math.sqrt(da * db); };
const half = P.slice().sort((a, b) => a.at - b.at), A = half.slice(0, half.length >> 1), B = half.slice(half.length >> 1);
for (const [name, f] of F) {
  console.log(`${name}: corr all ${spear(P.map(f), P.map(p => p.pct)).toFixed(3)} 1st ${spear(A.map(f), A.map(p => p.pct)).toFixed(3)} 2nd ${spear(B.map(f), B.map(p => p.pct)).toFixed(3)}`);
  const ok = P.filter(p => f(p) >= 0.4), bad = P.filter(p => f(p) < 0.4); console.log(`   cut 0.4 OK [${stat(ok)}] DOWN [${stat(bad)}]`);
}
const t = Date.now(); console.log('now: hour', hourAt(t), '6h', avgAt(t, 6, 1)?.toFixed(3), '12h', avgAt(t, 12, 1)?.toFixed(3), 'day', avgAt(t, 24, 1)?.toFixed(3));
