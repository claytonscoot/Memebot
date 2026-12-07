// FOMO paper run (owner Dec 6 9:31 PM CT): 60 minutes, paper only, no wallet, no keys.
import {rankFomo, fomoStep, FP} from './fomo-lib.mjs';
const END = Date.now() + 61 * 60e3, st = {}, seen = {};
let picks = [], scrAt = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const say = s => console.log(new Date(Date.now() - 6 * 3.6e6).toISOString().slice(11, 19) + ' ' + s);
async function scr() {
  try {
    const j = await (await fetch('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json?t=' + Date.now())).json();
    if (j.updated !== scrAt) { scrAt = j.updated; picks = rankFomo(j.coins); for (const p of picks) seen[p.mint] = p;
      say('picks (screener ' + Math.round((Date.now() - j.updated) / 60e3) + ' min old): ' + picks.map(p => `${p.symbol} ${p.score} $${Math.round(p.mcap / 1e3)}K 5m+${p.ch5m}% 1h${p.ch1h}%`).join(' | ')); }
  } catch (e) { say('screener err ' + e.message); }
}
async function prices(ids) {
  const out = {}; if (!ids.length) return out;
  try { const j = await (await fetch('https://lite-api.jup.ag/price/v3?ids=' + ids.join(','))).json(); for (const [m, v] of Object.entries(j)) if (v?.usdPrice) out[m] = v.usdPrice; } catch (e) {}
  return out;
}
let k = 0;
while (Date.now() < END) {
  if (k++ % 9 === 0) await scr();
  const ids = [...new Set([...picks.map(p => p.mint), ...Object.keys(st.open || {})])];
  const px = await prices(ids); const before = new Set(Object.keys(st.open || {})), nC = (st.closed || []).length;
  fomoStep(st, picks, px);
  for (const m of Object.keys(st.open)) if (!before.has(m)) { const p = st.open[m]; say(`PAPER BUY ${p.symbol} at $${Math.round(p.mcap / 1e3)}K MC (score ${p.score}, 5m +${p.ch5m}%)`); }
  for (const c of st.closed.slice(0, st.closed.length - nC)) say(`PAPER SELL ${c.symbol}: ${c.pct}% ($${c.usd}) after ${c.heldMin} min, best +${c.mfe}%, worst ${c.mae}% - ${c.why}`);
  await sleep(20e3);
}
const px = await prices(Object.keys(st.open || {}));
const openNow = Object.values(st.open || {}).map(p => { const pr = px[p.mint] || p.lastPx || p.entry, pct = (pr / p.entry - 1) * 100 - FP.cost; return {symbol: p.symbol, mcAtBuy: p.mcap, pct: +pct.toFixed(1), usd: +(FP.size * pct / 100).toFixed(2), mfe: +((p.peak / p.entry - 1) * 100).toFixed(1), min: Math.round((Date.now() - p.at) / 60e3)}; });
console.log('SUMMARY', JSON.stringify(st.summary));
console.log('OPEN', JSON.stringify(openNow));
console.log('CLOSED', JSON.stringify((st.closed || []).map(c => ({s: c.symbol, mc: c.mcap, pct: c.pct, usd: c.usd, mfe: c.mfe, mae: c.mae, min: c.heldMin, at10: c.at10, why: c.why}))));
console.log('SEEN', JSON.stringify(Object.values(seen).map(p => [p.symbol, p.score, Math.round(p.mcap / 1e3) + 'K', p.liveBlocks])));
