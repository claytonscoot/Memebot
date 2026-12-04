// Read-only: for today's losing trades, price path after the sell (GeckoTerminal 5-min candles).
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const j = async u => { for (let k = 0; k < 6; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) throw new Error(u + ' ' + r.status); await new Promise(z => setTimeout(z, 15000)); } throw new Error(u + ' 429 x6'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const H = await j(S + 'audit-data/history.json');
const day0 = Date.parse('2026-12-04T06:00:00Z');
const tr = H.trades.filter(t => t.at >= day0 && t.pnl < 0);
const out = [];
const mints = {}, cand = {}, sup = {}, livePx = {};
for (const t of tr) {
  try {
    if (!mints[t.file]) { const st = await j(S + t.file); mints[t.file] = st.mint || st.cfg?.contract; sup[t.file] = st.info?.supply ?? null; livePx[t.file] = st.price ?? null; }
    const mint = mints[t.file]; await sleep(2200);
    if (!cand[mint]) { const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); const pool = pools.data[0].attributes.address; await sleep(4000);
      cand[mint] = await j(`${GT}/pools/${pool}/ohlcv/minute?aggregate=5&limit=400&currency=usd&token=base`); await sleep(4000); }
    const d = cand[mint];
    const c = d.data.attributes.ohlcv_list.map(([ts, o, h, l, cl]) => ({t: ts * 1000, h: +h, l: +l, c: +cl})).sort((a, b) => a.t - b.t);
    const exit = t.exit, entry = t.entry, after = c.filter(x => x.t >= t.at), w = ms => after.filter(x => x.t < t.at + ms);
    const hi = a => a.length ? Math.max(...a.map(x => x.h)) : null, lo = a => a.length ? Math.min(...a.map(x => x.l)) : null;
    const before = c.filter(x => x.t >= t.at - t.held && x.t < t.at);
    out.push({coin: t.coin, at: new Date(t.at).toISOString().slice(11, 16), pnl: +t.pnl.toFixed(2), why: t.why, cost: +t.cost.toFixed(2), held: Math.round(t.held / 60e3), entry, exit, mint, supply: sup[t.file], botPrice: livePx[t.file],
      lowDuring: lo(before), highDuring: hi(before),
      hi1h: hi(w(3.6e6)), lo1h: lo(w(3.6e6)), hi3h: hi(w(3 * 3.6e6)), lo3h: lo(w(3 * 3.6e6)), now: c.length ? c[c.length - 1].c : null, nowAt: c.length ? new Date(c[c.length - 1].t).toISOString().slice(11, 16) : null});
  } catch (e) { out.push({coin: t.coin, at: t.at, err: e.message}); await sleep(3000); }
}
console.log(JSON.stringify(out));
