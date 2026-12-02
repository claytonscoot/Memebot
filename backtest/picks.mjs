// Check specific coins from the user's Phantom trending list: find the real contract by ticker + price, rug checks, dip-rule backtest.
// Read-only public data. No wallet, no trades.
import fs from 'node:fs';
const JUP = 'https://lite-api.jup.ag', GT = 'https://api.geckoterminal.com/api/v2';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(u) { for (let i = 0; i < 5; i++) { try { const r = await fetch(u); if (r.status === 429) { await sleep(8000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); } catch (e) { if (i === 4) throw e; await sleep(2000); } } }
const TARGETS = [['APE', 0.0555], ['QANX', 0.0188], ['AMC', 0.00483442], ['BILL', 0.00559529], ['SI', 0.0201]];
const SIZE = 4, NET = 0.04, DAY = 288;
const RULES = []; for (const dip of [0.2, 0.3, 0.4, 0.5]) for (const tp of [0.15, 0.3, 0.5]) for (const sl of [0.15, 0.25]) RULES.push({dip, tp, sl});
function run(c, r, from, to, liq) {
  const SIDE = 0.003 + SIZE / (Math.max(liq, 5000) / 2 + SIZE); let pos = null, wait = 0; const tr = [];
  for (let i = Math.max(from, DAY); i < to; i++) { const x = c[i];
    if (pos) { const sl = pos.e * (1 - r.sl), tp = pos.e * (1 + r.tp); let ex = 0; if (x.l <= sl) ex = Math.min(sl, x.o) * 0.99; else if (x.h >= tp) ex = Math.max(tp, x.o); if (ex) { tr.push(SIZE * (1 - SIDE) / pos.e * ex * (1 - SIDE) - SIZE - 2 * NET); pos = null; wait = i + 12; } continue; }
    if (i < wait) continue; let hi = 0; for (let k = i - DAY; k < i; k++) hi = Math.max(hi, c[k].h); const lim = hi * (1 - r.dip); if (x.l <= lim) pos = {e: Math.min(lim, x.o)}; }
  if (pos) tr.push(SIZE * (1 - SIDE) / pos.e * c[to - 1].c * (1 - SIDE) - SIZE - 2 * NET);
  return {pnl: +tr.reduce((s, t) => s + t, 0).toFixed(2), n: tr.length, w: tr.filter(t => t > 0).length};
}
const out = {at: new Date().toISOString(), coins: []};
for (const [sym, px] of TARGETS) {
  const row = {ticker: sym, phantomPrice: px};
  try {
    const found = (await j(`${JUP}/tokens/v2/search?query=${sym}`)).filter(t => String(t.symbol).toUpperCase() === sym);
    row.sameTicker = found.map(t => ({mint: t.id, price: t.usdPrice, liq: Math.round(t.liquidity || 0), mcap: Math.round(t.mcap || 0), verified: !!t.isVerified, holders: t.holderCount}));
    const m = found.filter(t => t.usdPrice > px * 0.7 && t.usdPrice < px * 1.3).sort((a, b) => (b.liquidity || 0) - (a.liquidity || 0))[0];
    if (!m) { row.error = 'no contract with that ticker near that price'; out.coins.push(row); continue; }
    const age = (Date.now() - Date.parse(m.firstPool?.createdAt || m.createdAt || 0)) / 864e5;
    Object.assign(row, {mint: m.id, name: m.name, price: m.usdPrice, mcap: Math.round(m.mcap || 0), liq: Math.round(m.liquidity || 0), holders: m.holderCount, ageDays: +age.toFixed(1), top10: m.audit?.topHoldersPercentage, mintOff: !!m.audit?.mintAuthorityDisabled, freezeOff: !!m.audit?.freezeAuthorityDisabled, organic: m.organicScoreLabel, verified: !!m.isVerified, tags: m.tags, launchpad: m.launchpad});
    const f = []; if (row.liq < 50000) f.push('liquidity under $50K'); if ((row.holders || 0) < 1000) f.push('under 1,000 holders'); if (age < 3) f.push('under 3 days old'); if ((row.top10 ?? 100) > 35) f.push('top 10 hold over 35%'); if (!row.mintOff) f.push('mint on'); if (!row.freezeOff) f.push('freeze on'); if (String(row.organic).toLowerCase() === 'low') f.push('mostly bot trading');
    if (found.some(t => t.id !== m.id && ((t.liquidity || 0) > (m.liquidity || 0) || (t.isVerified && !m.isVerified)))) f.push('a bigger or verified coin uses the same ticker');
    row.rugFlags = f;
    const p = await j(`${GT}/networks/solana/tokens/${m.id}/pools?page=1`); const addr = p.data?.[0]?.attributes?.address; await sleep(2200);
    let raw = [], before = null; for (let pg = 0; pg < 3; pg++) { const d = await j(`${GT}/networks/solana/pools/${addr}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base` + (before ? `&before_timestamp=${before}` : '')); const l = d.data?.attributes?.ohlcv_list || []; if (!l.length) break; raw.push(...l); before = l.at(-1)[0]; await sleep(2200); if (l.length < 1000) break; }
    const c = [...new Map(raw.map(x => [x[0], x])).values()].sort((a, b) => a[0] - b[0]).map(([t, o, h, l, cl]) => ({t, o, h, l, c: cl}));
    row.days = +(c.length / DAY).toFixed(1); const h = Math.floor(c.length / 2);
    row.rules = RULES.map(r => ({rule: `buy ${r.dip * 100}% under 24h high, +${r.tp * 100}%, stop -${r.sl * 100}%`, first: run(c, r, 0, h, row.liq), second: run(c, r, h, c.length, row.liq)}));
    row.passBoth = row.rules.filter(x => x.first.pnl > 0 && x.second.pnl > 0).length;
    row.rules.sort((a, b) => (b.first.pnl + b.second.pnl) - (a.first.pnl + a.second.pnl));
  } catch (e) { row.error = e.message; }
  out.coins.push(row); console.log(sym, row.mint, row.passBoth, JSON.stringify(row.rugFlags));
}
fs.writeFileSync(process.argv[2] || 'job.json', JSON.stringify(out, null, 1));
