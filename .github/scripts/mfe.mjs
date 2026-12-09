const S = 'https://memebot-live-bots.onrender.com/state/';
const H = await (await fetch(S + 'audit-data/history.json')).json();
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
for (const p of (H.positions || []).filter(p => p.closedAt >= Date.parse('2026-12-08T06:00:00Z') && p.pnl < 0))
  console.log(p.coin, 'bought', ct(p.openedAt), 'sold', ct(p.closedAt), 'cap', p.capIn.toFixed(2), 'mfe%', p.mfePct?.toFixed(2), 'maxProfit$', p.maxProfit, 'high', p.high, 'entry', p.entry, 'pnl', p.pnl.toFixed(2));
