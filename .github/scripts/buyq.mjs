// Read-only: today's trades, how they were bought (owner Dec 8 "we're not buying good right now")
const S = 'https://memebot-live-bots.onrender.com/state/';
const j = async u => { const r = await fetch(u); if (!r.ok) throw new Error(r.status + ' ' + u); return r.json(); };
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const H = await j(S + 'audit-data/history.json'), MH = await j(S + 'audit-data/market-history.json');
const mk = t => { let r = null; for (const x of MH) if (x.at <= t) r = x; return r; };
const day0 = Date.parse('2026-12-08T06:00:00Z');
for (const p of (H.positions || []).filter(p => p.openedAt >= day0).sort((a, b) => a.openedAt - b.openedAt)) {
  const m = mk(p.openedAt);
  console.log('POS', JSON.stringify({coin: p.coin, bought: ct(p.openedAt), sold: ct(p.closedAt), heldMin: Math.round((p.closedAt - p.openedAt) / 6e4), cap: p.capIn?.toFixed(2), pnl: p.pnl?.toFixed(2), mfe: p.mfePct, mae: p.maePct, why: String(p.why).slice(0, 160), mkt1h: m?.up1h, thesis: p.thesis, ctx: p.ctx}).slice(0, 1800));
}
// also any open positions bought today
for (const f of ['bounce-data/2j5SaS7x.json', 'bounce-data/METvsvVR.json']) { try { const s = await j(S + f); if (s.pos) console.log('OPEN', s.cfg?.coinName, ct(s.pos.at)); } catch (e) {} }
