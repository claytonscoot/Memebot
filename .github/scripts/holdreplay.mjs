// Read-only replay (owner Dec 8 "Sure test it"): loss-sale rules on every real losing trade since Dec 3.
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 8; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) throw new Error(r.status + ' ' + u); await sleep(6000 * (k + 1)); } throw new Error('429 ' + u); };
const H = await j(S + 'audit-data/history.json'), MH = await j(S + 'audit-data/market-history.json');
const mktDown = t => { let m = null; for (const x of MH) { if (x.at <= t) m = x; else break; } return m && m.up1h != null ? m.up1h < 0.4 : null; };
const P = (H.positions || []).filter(p => p.pnl < 0 && p.openedAt >= Date.parse('2026-12-03T12:00:00Z') && !/rug|owner|asked|danger|mint|freeze|dev/i.test(p.why || ''));
const fileOf = {}; for (const t of H.trades) if (t.sig) fileOf[t.sig] = t.file;
console.log('losing stop-type trades', P.length);
const res = [], cache = {};
for (const p of P) {
  try {
    const file = fileOf[p.sig] || (H.trades.find(t => t.coin === p.coin)?.file); let mint = null;
    try { const st = await j(S + file); mint = st.mint || st.cfg?.contract; } catch (e) {}
    if (!mint) { res.push({coin: p.coin, err: 'no mint'}); continue; }
    if (!cache[mint]) { await sleep(2500); const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); await sleep(2500);
      cache[mint] = (await j(`${GT}/pools/${pools.data[0].attributes.address}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&token=base`)).data.attributes.ohlcv_list.map(([ts, o, h, l, c]) => ({t: ts * 1000, l: +l, c: +c})).sort((a, b) => a.t - b.t); }
    const c = cache[mint], e = p.entry, cap = p.capIn, lossPct = (p.pnl / cap) * 100;
    const exitPx = p.finalOut != null && p.capIn ? null : null;
    // stop level: the real exit's distance for plain stops; Pois-type holds used their -16.6% stop
    const sPct = Math.max(-30, Math.min(-3, /Weekly-low/.test(p.why) ? -16.6 : lossPct));
    const after = c.filter(x => x.t >= p.openedAt);
    const i0 = after.findIndex(x => x.c <= e * (1 + sPct / 100)); if (i0 < 0) { res.push({coin: p.coin, err: 'stop not seen in candles', lossPct: +lossPct.toFixed(1)}); continue; }
    const T0 = after[i0], low7 = Math.min(...c.filter(x => x.t < T0.t && x.t >= T0.t - 7 * 864e5).map(x => x.l));
    const pnlAt = px => cap * (px / e - 1) - cap * 0.01; // ~1% sell cost
    const run = (floorPct, holdMkt, wk) => { const floor = e * (1 + floorPct / 100), wkLine = wk ? Math.max(low7 * 0.98, floor) : floor;
      for (let i = i0; i < after.length; i++) { const x = after[i];
        if (x.c >= e) return {px: e, at: x.t, how: 'back to entry'};
        if (x.c <= floor) return {px: x.c, at: x.t, how: 'floor'};
        if (wk) { if (x.c <= wkLine) return {px: x.c, at: x.t, how: '7d low'}; continue; }
        if (holdMkt) { const d = mktDown(x.t); if (d === false && x.c <= e * (1 + sPct / 100)) return {px: x.c, at: x.t, how: 'market OK, sold'}; continue; }
        return {px: x.c, at: x.t, how: 'stop'}; }
      const L = after[after.length - 1]; return {px: L.c, at: L.t, how: 'still held'}; };
    const R = {stop: run(-99, false, false), cur30: run(-30, false, true), cur20: run(-20, false, true), mkt20: run(-20, true, false)};
    res.push({coin: p.coin, opened: new Date(p.openedAt).toISOString().slice(5, 16), why: p.why, real: +p.pnl.toFixed(2), cap: +cap.toFixed(2), sPct: +sPct.toFixed(1), mktAtStop: mktDown(T0.t),
      ...Object.fromEntries(Object.entries(R).map(([k, v]) => [k, `${pnlAt(v.px).toFixed(2)} ${v.how} ${new Date(v.at).toISOString().slice(5, 16)}`]))});
  } catch (e) { res.push({coin: p.coin, err: String(e.message).slice(0, 80)}); }
}
for (const r of res) console.log(JSON.stringify(r));
const sum = k => res.filter(r => r[k]).reduce((a, r) => a + parseFloat(r[k]), 0).toFixed(2);
console.log('TOTALS real', res.filter(r => r.stop).reduce((a, r) => a + r.real, 0).toFixed(2), 'stop', sum('stop'), 'current(7dlow,-30)', sum('cur30'), '7dlow,-20', sum('cur20'), 'market-down hold,-20', sum('mkt20'), 'n', res.filter(r => r.stop).length);
