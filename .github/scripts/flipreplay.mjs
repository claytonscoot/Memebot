// Read-only replay (owner Dec 8 "test it first"): when the market flips green -> red while a trade is open,
// does tightening / locking / selling help vs what really happened? Funded closed trades since Dec 3, 15-min candles.
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 8; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) throw new Error(r.status + ' ' + u); await sleep(6000 * (k + 1)); } throw new Error('429 ' + u); };
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const H = await j(S + 'audit-data/history.json'), MH = (await j(S + 'audit-data/market-history.json')).filter(x => x.up1h != null).sort((a, b) => a.at - b.at);
console.log('market readings', MH.length, 'from', ct(MH[0].at), 'to', ct(MH[MH.length - 1].at));
// blended breadth: 0.7 x 24h average of up1h + 0.3 x up1h (same as live mkt-day-v1)
for (let i = 0, k = 0, sum = 0; i < MH.length; i++) { sum += MH[i].up1h; while (MH[k].at < MH[i].at - 864e5) { sum -= MH[k].up1h; k++; } MH[i].day = sum / (i - k + 1); MH[i].blend = 0.7 * MH[i].day + 0.3 * MH[i].up1h; MH[i].dayN = i - k + 1; }
const at = t => { let lo = 0, hi = MH.length - 1; if (t < MH[0].at) return null; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (MH[m].at <= t) lo = m; else hi = m - 1; } return MH[lo]; };
// a flip = first time during the trade the signal turns red after being green at some earlier point of the trade (or at entry)
const SIG = {
  'hour<40% 15m': {f: x => x.up1h < 0.4, hold: 15}, 'hour<40% 30m': {f: x => x.up1h < 0.4, hold: 30},
  'blend<40% 30m': {f: x => x.blend < 0.4, hold: 30}, 'day avg -8pts': {f: (x, e) => x.day <= e.day - 0.08, hold: 0},
};
function flipTime(sig, t0, t1) {
  const e = at(t0); if (!e) return null; let green = !sig.f(e, e), redSince = null;
  for (const x of MH) { if (x.at <= t0) continue; if (x.at >= t1) break;
    const red = sig.f(x, e); if (!red) { green = true; redSince = null; continue; }
    if (!green) continue; if (redSince == null) redSince = x.at; if (x.at - redSince >= sig.hold * 60e3) return x.at; }
  return null;
}
const fileOf = {}; for (const t of H.trades) if (t.sig) fileOf[t.sig] = t.file;
const P = (H.positions || []).filter(p => p.closedAt && p.openedAt >= Math.max(Date.parse('2026-12-03T12:00:00Z'), MH[0].at) && p.capIn > 0 && p.entry > 0).sort((a, b) => a.openedAt - b.openedAt);
const cache = {}, res = [];
for (const p of P) {
  try {
    const file = fileOf[p.sig] || H.trades.find(t => t.coin === p.coin)?.file; const st = await j(S + file); const mint = st.mint || st.cfg?.contract;
    if (!cache[mint]) { await sleep(2500); const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); await sleep(2500);
      cache[mint] = (await j(`${GT}/pools/${pools.data[0].attributes.address}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&token=base`)).data.attributes.ohlcv_list.map(([ts, o, h, l, c]) => ({t: ts * 1000, l: +l, c: +c})).sort((a, b) => a.t - b.t); }
    const e = p.entry, cap = p.capIn, pnlAt = px => cap * (px / e - 1) - cap * 0.012;
    const m = String(p.why).match(/stop set at (-?[\d.]+)%|stop \((-?[\d.]+)%\)/); const s0 = Math.max(-18, Math.min(-3, m ? +(m[1] ?? m[2]) : -10));
    const C = cache[mint].filter(x => x.t >= p.openedAt && x.t <= p.closedAt + 15 * 60e3);
    const r = {coin: p.coin, opened: ct(p.openedAt), closed: ct(p.closedAt), real: +p.pnl.toFixed(2)};
    for (const [name, sig] of Object.entries(SIG)) {
      const tf = flipTime(sig, p.openedAt, p.closedAt); if (!tf) { r[name] = {flip: false}; continue; }
      const bar = C.find(x => x.t >= tf) || C[C.length - 1]; if (!bar) { r[name] = {flip: 'no candles'}; continue; }
      const px = bar.c, up = px > e * 1.015, after = C.filter(x => x.t > bar.t);
      const sell = up ? pnlAt(px) : p.pnl;                                                     // sell only if in profit
      const sellAll = pnlAt(px);                                                                // sell no matter what
      const be = up ? (after.find(x => x.l <= e * 1.015) ? pnlAt(e * 1.015) : p.pnl) : p.pnl;  // stop to break-even if in profit
      const half = e * (1 + s0 / 200), hit = after.find(x => x.l <= half);                     // stop at half its distance
      const tight = px <= half ? pnlAt(px) : hit ? pnlAt(half) : p.pnl;
      r[name] = {flip: ct(tf), pctThen: +((px / e - 1) * 100).toFixed(1), sell: +sell.toFixed(2), sellAll: +sellAll.toFixed(2), be: +be.toFixed(2), tight: +tight.toFixed(2)};
    }
    res.push(r);
  } catch (err) { res.push({coin: p.coin, err: String(err.message).slice(0, 60)}); }
}
for (const r of res) console.log(JSON.stringify(r));
const ok = res.filter(r => r.real != null);
console.log('TRADES', ok.length, 'real total', ok.reduce((a, r) => a + r.real, 0).toFixed(2));
for (const name of Object.keys(SIG)) {
  const fl = ok.filter(r => r[name]?.flip && r[name].flip !== 'no candles'), sum = k => fl.reduce((a, r) => a + r[name][k], 0);
  const realF = fl.reduce((a, r) => a + r.real, 0);
  console.log(`SIGNAL ${name}: flips in ${fl.length} trades | real on those ${realF.toFixed(2)} | sell if in profit ${sum('sell').toFixed(2)} | sell all ${sum('sellAll').toFixed(2)} | break-even stop ${sum('be').toFixed(2)} | half stop ${sum('tight').toFixed(2)} | winners hit: sellAll cuts ${fl.filter(r => r.real > 0 && r[name].sellAll < r.real).length}/${fl.filter(r => r.real > 0).length}`);
}
