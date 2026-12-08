// Read-only (owner Dec 8 "verify ... bad entry pricing"; "limit orders only?"): fill quality on recent real trades and
// a limit-buy replay (buy rests at the price seen at the signal; fills only if 1-min lows touch it within N minutes).
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async u => { for (let k = 0; k < 8; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) throw new Error(r.status + ' ' + u); await sleep(6000 * (k + 1)); } throw new Error('429 ' + u); };
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const H = await j(S + 'audit-data/history.json');
const T = (H.trades || []).filter(t => t.fees && !t.costUnknown);
console.log('sales with fee records', T.length, 'from', T.length ? ct(Math.min(...T.map(t => t.at))) : '-');
// sells: under = value at the trigger price minus what we got (excl. network fee); positive = worse than trigger
let su = 0, sv = 0, sf = 0; const sp = [];
for (const t of T) { const f = t.fees; if (f.sellUnder == null) continue; const val = t.out + f.sellUnder + (f.sellFee || 0); su += f.sellUnder; sf += f.sellFee || 0; sv += val; sp.push(f.sellUnder / val * 100); }
sp.sort((a, b) => a - b);
console.log(`SELLS n=${sp.length}: got $${su.toFixed(2)} less than the trigger price (${(su / sv * 100).toFixed(2)}% of $${sv.toFixed(2)}), network fees $${sf.toFixed(2)}; median ${sp[sp.length >> 1]?.toFixed(2)}%, worst ${sp[sp.length - 1]?.toFixed(2)}%`);
// buys: one per position (first sale record carries the buy's fees)
const P = new Map(); for (const t of T) { const k = t.coin + '|' + t.entry; if (!P.has(k) && t.fees.buyOver != null) P.set(k, t); }
let bo = 0, bc = 0, bf = 0, br = 0; const bp = [];
for (const t of P.values()) { const f = t.fees, cap = t.capIn ?? t.cost; bo += f.buyOver; bf += f.buyFee || 0; br += f.rent || 0; bc += cap; bp.push(f.buyOver / cap * 100); }
bp.sort((a, b) => a - b);
console.log(`BUYS n=${bp.length}: paid $${bo.toFixed(2)} over the price seen at the signal (${(bo / bc * 100).toFixed(2)}% of $${bc.toFixed(2)}), network fees $${bf.toFixed(2)}, coin-account rent $${br.toFixed(2)} (refundable); median ${bp[bp.length >> 1]?.toFixed(2)}%, worst ${bp[bp.length - 1]?.toFixed(2)}%`);
// limit-buy replay on closed positions since Dec 5 (1-min candles): rest at the signal price for 10 / 30 min
const fileOf = {}; for (const t of H.trades) if (t.sig) fileOf[t.sig] = t.file;
const pos = (H.positions || []).filter(p => p.closedAt && p.openedAt >= Date.parse('2026-12-05T12:00:00Z') && p.capIn > 0 && p.entry > 0);
const over = new Map(); for (const t of P.values()) over.set(t.coin + '|' + t.entry, t.fees.buyOver / (t.capIn ?? t.cost));
const res = [], cache = {};
for (const p of pos) {
  try {
    const file = fileOf[p.sig] || H.trades.find(t => t.coin === p.coin)?.file; const st = await j(S + file); const mint = st.mint || st.cfg?.contract;
    if (!cache[mint]) { await sleep(2500); const pools = await j(`${GT}/tokens/${mint}/pools?page=1`); cache[mint] = pools.data[0].attributes.address; }
    await sleep(2500);
    const C = (await j(`${GT}/pools/${cache[mint]}/ohlcv/minute?aggregate=1&limit=60&before_timestamp=${Math.floor(p.openedAt / 1000) + 45 * 60}&currency=usd&token=base`)).data.attributes.ohlcv_list.map(([ts, o, h, l, c]) => ({t: ts * 1000, l: +l})).sort((a, b) => a.t - b.t);
    const ov = over.get(p.coin + '|' + p.entry) ?? 0.005, seen = p.entry * (1 - ov);
    const touch = mins => C.some(x => x.t > p.openedAt && x.t <= p.openedAt + mins * 60e3 && x.l <= seen);
    const r = {coin: p.coin, opened: ct(p.openedAt), pnl: +p.pnl.toFixed(2), overPct: +(ov * 100).toFixed(2), save: +(p.capIn * ov).toFixed(2), fill10: touch(10), fill30: touch(30)};
    res.push(r); console.log(JSON.stringify(r));
  } catch (e) { console.log('ERR', p.coin, String(e.message).slice(0, 60)); }
}
for (const m of [10, 30]) {
  const f = res.filter(r => r['fill' + m]), miss = res.filter(r => !r['fill' + m]);
  const saved = f.reduce((a, r) => a + r.save, 0), lostWin = miss.filter(r => r.pnl > 0).reduce((a, r) => a + r.pnl, 0), avoidedLoss = -miss.filter(r => r.pnl < 0).reduce((a, r) => a + r.pnl, 0);
  console.log(`LIMIT BUY at signal price, wait ${m} min: ${f.length}/${res.length} fill (save $${saved.toFixed(2)}); ${miss.length} missed: winners lost $${lostWin.toFixed(2)}, losers avoided $${avoidedLoss.toFixed(2)}; NET vs real ${(saved - lostWin + avoidedLoss).toFixed(2)}`);
}
