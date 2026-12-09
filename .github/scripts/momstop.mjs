// Read-only replay (owner Dec 8 "momentum ... shorter stop loss"): cap the momentum stop at -6/-8/-10/-12% on real momentum trades.
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 8; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) throw new Error(r.status + ' ' + u); await sleep(6000 * (k + 1)); } throw new Error('429 ' + u); };
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const H = await j(S + 'audit-data/history.json');
const momSig = new Set(H.trades.filter(t => t.mom).map(t => t.coin + '|' + t.entry));
const fileOf = {}; for (const t of H.trades) if (t.sig) fileOf[t.sig] = t.file;
const P = (H.positions || []).filter(p => p.closedAt && p.capIn > 0 && (momSig.has(p.coin + '|' + p.entry) || /Momentum/.test(p.why || '')));
const cache = {}, res = [];
for (const p of P) {
  try {
    const file = fileOf[p.sig] || H.trades.find(t => t.coin === p.coin)?.file; const st = await j(S + file); const mint = st.mint || st.cfg?.contract;
    if (!cache[mint]) { await sleep(2500); const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); await sleep(2500);
      cache[mint] = (await j(`${GT}/pools/${pools.data[0].attributes.address}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base`)).data.attributes.ohlcv_list.map(([ts, o, h, l, c]) => ({t: ts * 1000, h: +h, l: +l})).sort((a, b) => a.t - b.t); }
    const e = p.entry, cap = p.capIn, pnlAt = px => cap * (px / e - 1) - cap * 0.012;
    const C = cache[mint].filter(x => x.t >= p.openedAt && x.t + 5 * 60e3 <= p.closedAt);
    const r = {coin: p.coin, opened: ct(p.openedAt), real: +p.pnl.toFixed(2), maePct: p.maePct?.toFixed(1), candles: C.length};
    for (const cut of [6, 8, 10, 12]) { const s = e * (1 - cut / 100), hit = C.find(x => x.l <= s); r['s' + cut] = +(hit ? pnlAt(s) : p.pnl).toFixed(2); }
    res.push(r); console.log(JSON.stringify(r));
  } catch (err) { console.log('ERR', p.coin, String(err.message).slice(0, 60)); }
}
const tot = k => res.reduce((a, r) => a + r[k], 0).toFixed(2);
console.log('MOM TRADES', res.length, 'real', tot('real'), '| stop -6%', tot('s6'), '| -8%', tot('s8'), '| -10%', tot('s10'), '| -12%', tot('s12'));
