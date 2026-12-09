// Read-only replay (owner Dec 8 "once it hits 4% we do a trailing stop ... between 7% and 20%"): every closed real trade
// since Dec 3, 15-min candles. Variants only act before the real exit; otherwise the real result stands.
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 8; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) throw new Error(r.status + ' ' + u); await sleep(6000 * (k + 1)); } throw new Error('429 ' + u); };
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const H = await j(S + 'audit-data/history.json');
const fileOf = {}; for (const t of H.trades) if (t.sig) fileOf[t.sig] = t.file;
const P = (H.positions || []).filter(p => p.closedAt && p.openedAt >= Date.parse('2026-12-03T12:00:00Z') && p.capIn > 0 && p.entry > 0).sort((a, b) => a.openedAt - b.openedAt);
const cache = {}, res = [];
for (const p of P) {
  try {
    const file = fileOf[p.sig] || H.trades.find(t => t.coin === p.coin)?.file; const st = await j(S + file); const mint = st.mint || st.cfg?.contract;
    if (!cache[mint]) { await sleep(2500); const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); await sleep(2500);
      cache[mint] = (await j(`${GT}/pools/${pools.data[0].attributes.address}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&token=base`)).data.attributes.ohlcv_list.map(([ts, o, h, l, c]) => ({t: ts * 1000, h: +h, l: +l, c: +c})).sort((a, b) => a.t - b.t); }
    const e = p.entry, cap = p.capIn, pnlAt = px => cap * (px / e - 1) - cap * 0.012;
    const C = cache[mint].filter(x => x.t >= p.openedAt && x.t + 15 * 60e3 <= p.closedAt); // candles fully before the real exit
    const sd = p.thesis?.stopDistancePct, trail = Math.max(7, Math.min(20, Number.isFinite(sd) ? sd : 10)) / 100;
    const sim = (arm, mode) => { let peak = 0, armed = false;
      for (const x of C) {
        if (armed) { let stop = mode === 'be' ? e * 1.015 : peak * (1 - trail); if (mode === 'trailBE') stop = Math.max(stop, e * 1.015);
          if (x.l <= stop) return {v: pnlAt(stop), how: 'exit'}; }
        peak = Math.max(peak, x.h); if (peak >= e * (1 + arm)) armed = true;
      }
      return {v: p.pnl, how: 'real'}; };
    const r = {coin: p.coin, opened: ct(p.openedAt), real: +p.pnl.toFixed(2), trail: Math.round(trail * 100)};
    for (const [k, arm, mode] of [['be4', 0.04, 'be'], ['trail4', 0.04, 'trail'], ['trail4BE', 0.04, 'trailBE'], ['be6', 0.06, 'be'], ['trail6BE', 0.06, 'trailBE']]) { const s = sim(arm, mode); r[k] = +s.v.toFixed(2); r[k + 'How'] = s.how; }
    res.push(r);
  } catch (err) { res.push({coin: p.coin, err: String(err.message).slice(0, 60)}); }
}
for (const r of res) console.log(JSON.stringify(r));
const ok = res.filter(r => r.real != null), tot = k => ok.reduce((a, r) => a + r[k], 0).toFixed(2);
const cutWin = k => ok.filter(r => r.real > 0 && r[k] < r.real - 0.01).length, saved = k => ok.filter(r => r[k] > r.real + 0.01).length;
console.log('TRADES', ok.length, 'real', tot('real'));
for (const k of ['be4', 'trail4', 'trail4BE', 'be6', 'trail6BE']) console.log(k, 'total', tot(k), '| trades improved', saved(k), '| winners cut', cutWin(k));
