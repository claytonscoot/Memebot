const S = 'https://memebot-live-bots.onrender.com/state/';
const j = async u => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); };
const H = await j(S + 'audit-data/history.json'); const sup = {};
const rows = [];
for (const t of H.trades) {
  if (!(t.file in sup)) { try { const st = await j(S + t.file); sup[t.file] = {s: st.info?.supply ?? null, cur: st.cfg?.coinName, own: !/^(auto|bounce)-data/.test(t.file)}; } catch (e) { sup[t.file] = {s: null}; } }
  const s = sup[t.file];
  rows.push({coin: t.coin, file: t.file, at: t.at, partial: !!t.partial, pnl: t.pnl, cost: t.cost, mom: !!t.mom, mc: s.s && t.entry ? t.entry * s.s : null, own: s.own, why: t.why});
}
console.log(JSON.stringify(rows));
