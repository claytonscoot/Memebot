// Read-only (owner Dec 8 "increase it a little bit more"): win streak + wider-stop replay.
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 8; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) throw new Error(r.status + ' ' + u); await sleep(6000 * (k + 1)); } throw new Error('429 ' + u); };
const H = await j(S + 'audit-data/history.json');
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const P = (H.positions || []).filter(p => p.closedAt).sort((a, b) => a.closedAt - b.closedAt);
console.log('== closed whole trades in order (CT close time, coin, $, %)');
let run = 0, best = {n: 0};
for (const p of P) { const w = p.pnl > 0; run = w ? run + 1 : 0; if (run > best.n) best = {n: run, end: p.closedAt}; console.log(ct(p.closedAt), p.coin, p.pnl.toFixed(2), (p.pnl / p.capIn * 100).toFixed(1) + '%', w ? 'W' : 'L', run, (p.why || '').slice(0, 50)); }
console.log('longest win streak', best.n, 'ending', ct(best.end));
// open trades now, with when they were bought
for (const f of ['bounce-data/2j5SaS7x.json', 'bounce-data/4CxjZyMN.json', 'bounce-data/AUuCEHQ7.json', 'bounce-data/DtcicPCK.json', 'bounce-data/METvsvVR.json', 'bounce-data/6GmAFSYs.json']) {
  try { const s = await j(S + f); if (s.pos) console.log('OPEN', s.cfg?.coinName, 'bought', ct(s.pos.at), 'pct', ((s.price / s.pos.entry - 1) * 100).toFixed(1), 'capIn', (s.pos.capIn || s.pos.cost).toFixed(2)); } catch (e) {}
}
// wider-stop replay on stop-type losers (whole trades) since Dec 3
const fileOf = {}; for (const t of H.trades) if (t.sig) fileOf[t.sig] = t.file;
const L = P.filter(p => p.pnl < 0 && p.openedAt >= Date.parse('2026-12-03T12:00:00Z') && !/rug|owner|asked|danger|mint|freeze|dev/i.test(p.why || ''));
const cache = {}, res = [];
for (const p of L) {
  try {
    const file = fileOf[p.sig] || H.trades.find(t => t.coin === p.coin)?.file; const st = await j(S + file); const mint = st.mint || st.cfg?.contract;
    if (!cache[mint]) { await sleep(2500); const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); await sleep(2500);
      cache[mint] = (await j(`${GT}/pools/${pools.data[0].attributes.address}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&token=base`)).data.attributes.ohlcv_list.map(([ts, o, h, l, c]) => ({t: ts * 1000, l: +l, c: +c})).sort((a, b) => a.t - b.t); }
    const e = p.entry, cap = p.capIn, loss = p.pnl / cap * 100;
    const m = String(p.why).match(/stop set at (-?[\d.]+)%|stop \((-?[\d.]+)%\)/); let s0 = m ? +(m[1] ?? m[2]) : Math.max(-18, loss); if (/Weekly-low/.test(p.why)) s0 = -16.6; s0 = Math.max(-18, Math.min(-3, s0));
    const s1 = Math.max(-20, s0 - 2), minLoss = Math.max(1, Math.min(5, 0.25 * cap));
    const after = cache[mint].filter(x => x.t >= p.openedAt); const pnlAt = px => cap * (px / e - 1) - cap * 0.01;
    const sim = (s, ml) => { for (const x of after) { if (x.c >= e * 1.08) return [pnlAt(e * 1.04), 'recovered, kept ~+4%']; if (x.c <= e * (1 + s / 100) && (!ml || -pnlAt(x.c) >= minLoss)) return [pnlAt(x.c), 'stop']; } const z = after[after.length - 1]; return [pnlAt(z.c), 'still open']; };
    const r = {coin: p.coin, opened: ct(p.openedAt), real: +p.pnl.toFixed(2), s0, s1, minLoss: +minLoss.toFixed(2)};
    for (const [k, s, ml] of [['cur', s0, false], ['curML', s0, true], ['wide', s1, false], ['wideML', s1, true]]) { const [v, how] = sim(s, ml); r[k] = +v.toFixed(2); r[k + 'How'] = how; }
    res.push(r);
  } catch (e) { res.push({coin: p.coin, err: String(e.message).slice(0, 60)}); }
}
for (const r of res) console.log(JSON.stringify(r));
const tot = k => res.filter(r => r[k] != null).reduce((a, r) => a + r[k], 0).toFixed(2);
console.log('TOTALS n', res.filter(r => r.cur != null).length, 'real', tot('real'), 'stop now (no min loss)', tot('cur'), 'stop now + 25% min loss', tot('curML'), 'wider (no min loss)', tot('wide'), 'wider + 25% min loss', tot('wideML'));
