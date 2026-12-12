// Read-only: list Solana coins up on BOTH 1h and 24h (GeckoTerminal), with hourly-shape check.
import fs from 'fs';
const sl = ms => new Promise(r => setTimeout(r, ms));
const GT = 'https://api.geckoterminal.com/api/v2/networks/solana/';
async function gt(p) { for (let k = 0; k < 6; k++) { await sl(2200); try { const r = await fetch(GT + p, {headers: {accept: 'application/json'}}); if (r.status === 429) { await sl(12000); continue; } if (!r.ok) return null; return await r.json(); } catch (e) {} } return null; }
const SKIP = new Set(['So11111111111111111111111111111111111111112','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v','Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);
let banned = []; try { banned = JSON.parse(fs.readFileSync('bot/banned.json', 'utf8')); } catch (e) {}
const lists = [];
for (let pg = 1; pg <= 5; pg++) lists.push(`trending_pools?duration=1h&page=${pg}`);
for (let pg = 1; pg <= 3; pg++) lists.push(`trending_pools?duration=24h&page=${pg}`);
for (let pg = 1; pg <= 5; pg++) lists.push(`pools?sort=h24_volume_usd_desc&page=${pg}`);
for (let pg = 1; pg <= 5; pg++) lists.push(`pools?sort=h24_tx_count_desc&page=${pg}`);
const by = {}; let seen = 0;
for (const q of lists) {
  const d = await gt(q); for (const p of d?.data || []) { seen++;
    const a = p.attributes; const mint = p.relationships?.base_token?.data?.id?.replace('solana_', ''); if (!mint || SKIP.has(mint)) continue;
    const liq = +a.reserve_in_usd || 0; if (by[mint] && by[mint].liq >= liq) continue;
    const ch = a.price_change_percentage || {};
    by[mint] = {mint, name: a.name, pool: a.address, mc: +a.market_cap_usd || 0, fdv: +a.fdv_usd || 0, price: +a.base_token_price_usd, liq,
      m5: +ch.m5, h1: +ch.h1, h6: +ch.h6, h24: +ch.h24, vol24: +a.volume_usd?.h24 || 0, created: a.pool_created_at,
      b1: a.transactions?.h1?.buyers, s1: a.transactions?.h1?.sellers, buys24: a.transactions?.h24?.buys, sells24: a.transactions?.h24?.sells};
  }
}
const all = Object.values(by); const up = all.filter(c => c.h1 > 0 && c.h24 > 0);
for (const c of up) c.banned = banned.some(b => b.mint === c.mint);
up.sort((a, b) => b.h1 - a.h1);
// hourly shape for coins with MC (or FDV) >= $300K
for (const c of up) { const m = c.mc || c.fdv; if (m < 3e5) continue;
  const d = await gt(`pools/${c.pool}/ohlcv/hour?limit=48&currency=usd&token=base`); const L = (d?.data?.attributes?.ohlcv_list || []).slice().reverse(); // oldest first [t,o,h,l,c,v]
  if (L.length < 6) continue; const H = L.slice(-24);
  const green = H.filter(x => x[4] > x[1]).length; const total = Math.log(H.at(-1)[4] / H[0][1]);
  const moves = H.map(x => Math.log(x[4] / x[1])); const best = Math.max(...moves);
  const hi24 = Math.max(...H.map(x => x[2])); const lo = (a, b) => Math.min(...H.slice(a, b).map(x => x[3]));
  const vols = H.map(x => x[5]).sort((a, b) => a - b); const medV = vols[12] || 0; const maxV = vols.at(-1);
  c.shape = {hours: H.length, green, bestHourPct: +(100 * (Math.exp(best) - 1)).toFixed(1), spikeShare: total > 0 ? +(best / total).toFixed(2) : null,
    offHighPct: +(100 * (H.at(-1)[4] / hi24 - 1)).toFixed(1), lows: [lo(0, 8), lo(8, 16), lo(16, 24)].map(v => +v.toPrecision(4)), higherLows: lo(16, 24) > lo(8, 16) && lo(8, 16) > lo(0, 8),
    volSpike: medV ? +(maxV / medV).toFixed(1) : null, d2: L.length >= 48 ? +(100 * (L[24][1] / L[0][1] - 1)).toFixed(1) : null, closes: H.map(x => +x[4].toPrecision(4))};
}
const out = {at: new Date().toISOString(), poolsSeen: seen, coins: all.length, upBoth: up.length, list: up};
fs.writeFileSync('upboth.json', JSON.stringify(out, null, 1));
console.log('seen', seen, 'coins', all.length, 'upBoth', up.length);
