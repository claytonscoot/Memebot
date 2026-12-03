// Support and resistance lines from the 1-hour, daily and weekly charts (GeckoTerminal candles).
// Same method as the bots use in steady.mjs: turning points on each chart, grouped when within 3% of each other.
const GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
async function getJSON(url) {
  const r = await fetch(url, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(15000)});
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
function pivots(rows, n, src, out) {
  for (let i = n; i < rows.length - n; i++) {
    const w = rows.slice(i - n, i + n + 1);
    if (rows[i].l <= Math.min(...w.map(r => r.l))) out.push({v: rows[i].l, src});
    if (rows[i].h >= Math.max(...w.map(r => r.h))) out.push({v: rows[i].h, src});
  }
}
export async function poolOf(mint) {
  const p = await getJSON(`${GT}/tokens/${mint}/pools?page=1`);
  return p?.data?.[0]?.attributes?.address || null;
}
export async function loadLines(pool) {
  const get = async (tf, limit) => {
    const d = await getJSON(`${GT}/pools/${pool}/ohlcv/${tf}?aggregate=1&limit=${limit}&currency=usd&token=base`);
    return (d?.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c]) => ({t: t * 1000, h: +h, l: +l, c: +c})).sort((a, b) => a.t - b.t);
  };
  return linesFrom(await get('hour', 168), await get('day', 180));
}
// Same lines from candles already downloaded (shared candle feed, Dec 3): rows are {t, h, l, c}
export function linesFrom(hr, day) {
  const wk = [];
  for (const d of day) { const key = Math.floor(d.t / 6048e5); const w = wk[wk.length - 1]; if (w && w.key === key) { w.h = Math.max(w.h, d.h); w.l = Math.min(w.l, d.l); } else wk.push({key, h: d.h, l: d.l}); }
  const pts = [];
  pivots(hr, 2, '1h', pts); pivots(day, 2, 'daily', pts); pivots(wk, 1, 'weekly', pts);
  if (day.length) { pts.push({v: Math.min(...day.map(d => d.l)), src: 'all-time low'}); pts.push({v: Math.max(...day.map(d => d.h)), src: 'all-time high'}); }
  pts.sort((a, b) => a.v - b.v);
  const lines = [];
  for (const x of pts) { const g = lines[lines.length - 1]; if (g && x.v <= g.lo * 1.03) { g.vs.push(x.v); g.src.add(x.src); } else lines.push({lo: x.v, vs: [x.v], src: new Set([x.src])}); }
  return lines.map(g => ({v: g.vs.reduce((a, b) => a + b, 0) / g.vs.length, touches: g.vs.length, src: [...g.src].join('+')}));
}
export function levelsAt(lines, price) {
  const sup = [...lines].reverse().find(x => x.v <= price * 1.005) || null;
  const res = lines.find(x => x.v > price * 1.03) || null;
  return {sup, res};
}
