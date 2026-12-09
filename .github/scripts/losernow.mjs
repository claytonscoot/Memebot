// Read-only: today's losing sells vs the coin's price now (DexScreener), owner Dec 8 "have they recovered?"
const S = 'https://memebot-live-bots.onrender.com/state/';
const j = async u => { const r = await fetch(u); if (!r.ok) throw new Error(r.status + ' ' + u); return r.json(); };
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const H = await j(S + 'audit-data/history.json');
const day0 = Date.parse('2026-12-08T06:00:00Z');
const fileOf = {}; for (const t of H.trades) if (t.sig) fileOf[t.sig] = t.file;
const L = (H.positions || []).filter(p => p.closedAt >= day0 && p.pnl < 0);
for (const p of L) {
  try {
    const file = fileOf[p.sig] || H.trades.find(t => t.coin === p.coin)?.file; const st = await j(S + file); const mint = st.mint || st.cfg?.contract;
    const d = await j('https://api.dexscreener.com/latest/dex/tokens/' + mint); const pr = (d.pairs || []).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    const now = +pr.priceUsd, mc = pr.marketCap || pr.fdv, exit = p.exit ?? p.avgExit ?? null, k = mc / now;
    console.log(JSON.stringify({coin: p.coin, bought: ct(p.openedAt), sold: ct(p.closedAt), pnl: +p.pnl.toFixed(2), buyMC: +(p.entry * k / 1e6).toFixed(2), sellMC: exit ? +(exit * k / 1e6).toFixed(2) : null, nowMC: +(mc / 1e6).toFixed(2), vsSell: exit ? +((now / exit - 1) * 100).toFixed(1) : null, vsBuy: +((now / p.entry - 1) * 100).toFixed(1), keys: exit ? undefined : Object.keys(p).join(',')}));
  } catch (e) { console.log('ERR', p.coin, e.message.slice(0, 80)); }
}
