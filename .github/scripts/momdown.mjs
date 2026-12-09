// Read-only replay (owner Dec 8 8:32 PM CT): momentum signals taken while the market was DOWN (breadth < 40% of $1M+ coins
// up on the hour), on current rules incl. trail4 (+4% -> break-even floor + 7-20% trail), keephalf, momkeep. $10 per trade.
const S = 'https://memebot-live-bots.onrender.com/state/', GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = async u => { try { const r = await fetch(u); return r.ok ? await r.json() : null; } catch (e) { return null; } };
const gt = async u => { for (let k = 0; k < 8; k++) { const r = await fetch(u, {headers: {accept: 'application/json'}}); if (r.ok) return r.json(); if (r.status !== 429) return null; await sleep(6000 * (k + 1)); } return null; };
const ct = t => new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ');
const MH = await get(S + 'audit-data/market-history.json') || [];
const hourAt = t => { let m = null; for (const x of MH) { if (x.at <= t) m = x; else break; } return m && t - m.at < 30 * 60e3 ? m.up1h : null; };
const dayAt = t => { const w = MH.filter(x => x.at <= t && x.at > t - 864e5 && x.up1h != null); return w.length >= 100 ? w.reduce((a, x) => a + x.up1h, 0) / w.length : null; };
// decision files
let names = new Set();
const lst = await fetch(S + 'decisions/').then(r => r.ok ? r.text() : '').catch(() => '');
console.log('listing', lst.slice(0, 200).replace(/\s+/g, ' '));
try { const L = JSON.parse(lst); for (const x of (Array.isArray(L) ? L : L.files || [])) { const n = String(x.name || x).replace(/-\d{4}-\d\d-\d\d\.json$/, ''); if (n) names.add(n); } } catch (e) { for (const m of lst.matchAll(/([a-z]+-data-[A-Za-z0-9]+)-\d{4}-\d\d-\d\d\.json/g)) names.add(m[1]); }
if (!names.size) {
  const H = await get(S + 'audit-data/history.json'); for (const t of H?.trades || []) if (t.file) names.add(t.file.replace(/\.json$/, '').split('/').slice(-2).join('-'));
  const A = await get(S + 'bounce-data/active.json'); for (const x of (Array.isArray(A) ? A : A?.active || [])) if (x?.key) names.add('bounce-data-' + x.key);
  const F = await get(S + 'audit-data/funnel.json'); for (const e of F?.events || F?.rot || []) if (e?.key) names.add('bounce-data-' + e.key);
}
console.log('decision files', names.size);
const scr = await get('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json');
const mints = (scr?.coins || scr?.rows || scr || []).map?.(c => c.mint || c.address).filter(Boolean) || [];
const sig = [], res = {};
for (const n of names) for (const d of ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09']) {
  const arr = await get(S + 'decisions/' + n + '-' + d + '.json'); if (!Array.isArray(arr)) continue;
  for (const r of arr) { if (r.type === 'mom_signal') sig.push({...r, file: n}); if (r.type === 'mom_result') res[n + '|' + r.at] = r; }
}
console.log('momentum signals', sig.length);
const pools = {}, candles = {}, out = [];
for (const s of sig.sort((a, b) => a.at - b.at)) {
  const h = hourAt(s.at), dd = dayAt(s.at); if (h == null) continue;
  const key = s.file.split('-').pop(); let mint = s.mint || mints.find(m => m.startsWith(key));
  if (!mint) { const st = await get(S + s.file.replace(/-([^-]+)$/, '/$1') + '.json'); mint = st?.cfg?.contract; }
  if (!mint) { out.push({coin: s.coin, at: s.at, h, err: 'no mint'}); continue; }
  if (!(mint in pools)) { await sleep(2200); const p = await gt(`${GT}/tokens/${mint}/pools?page=1`); const p0 = p?.data?.[0]; pools[mint] = p0 ? {a: p0.attributes.address, liq: +p0.attributes.reserve_in_usd} : null; }
  const P = pools[mint]; if (!P) { out.push({coin: s.coin, at: s.at, h, err: 'no pool'}); continue; }
  if (!candles[mint]) { await sleep(2200); const c = await gt(`${GT}/pools/${P.a}/ohlcv/minute?aggregate=5&limit=1000&before_timestamp=${Math.floor(Date.now() / 1000)}&currency=usd&token=base`);
    candles[mint] = (c?.data?.attributes?.ohlcv_list || []).map(([ts, o, hi, l, cl]) => ({t: ts * 1000, h: +hi, l: +l, c: +cl})).sort((a, b) => a.t - b.t); }
  const C = candles[mint]; if (!C.length || C[0].t > s.at - 4 * 3.6e6) { out.push({coin: s.coin, at: s.at, h, err: 'candles start ' + (C[0] ? ct(C[0].t) : 'none')}); continue; }
  const pre = C.filter(x => x.t < s.at && x.t >= s.at - 6 * 3.6e6), hi4 = Math.max(...C.filter(x => x.t < s.at - 60 * 60e3 && x.t >= s.at - 4 * 3.6e6).map(x => x.h)), lo6 = Math.min(...pre.map(x => x.l));
  const after = C.filter(x => x.t >= s.at && x.t <= s.at + 48 * 3.6e6);
  out.push({coin: s.coin, at: s.at, h, d: dd, conf: s.conf, px: s.price, stop: s.stop, liq: P.liq, over4h: (s.price / hi4 - 1) * 100, up6: (s.price / lo6 - 1) * 100, after, paper: res[s.file + '|' + s.at]?.netPct ?? null, funded: s.funded});
}
// simulator: entry +0.5%, exits per live rules; sale 0.2% under the trigger; fees ~$0.01 each side.
function sim(t, {cap = null, size = 10} = {}) {
  const e = t.px * 1.005; let sd = (1 - t.stop / t.px) * 100; if (cap) sd = Math.min(sd, cap); const st0 = e * (1 - sd / 100);
  const tr = Math.max(7, Math.min(20, sd || 10)); let peak = e, armed = false;
  for (const x of t.after) {
    let stop = st0;
    if (peak >= e * 1.10) stop = Math.max(stop, e * 1.015);                         // momentum break-even at +10%
    if (peak >= e * 1.04 && armed) stop = Math.max(stop, e * 1.015, peak * (1 - tr / 100)); // trail4
    if (peak >= e * 1.15) stop = Math.max(stop, e * (1 + 0.4 * (peak / e - 1)));      // momkeep 40% of peak gain
    if (peak >= e * 1.10) { const kh = e * (1 + 0.5 * (peak / e - 1)); if (kh >= e * 1.015) stop = Math.max(stop, kh); } // keephalf
    if (peak >= e * 1.20) stop = Math.max(stop, peak * 0.80);
    if (x.l <= stop) { const px = Math.min(stop, x.h) * 0.998; return size * (px / e - 1) - 0.02; }
    if (x.h > peak) { peak = x.h; if (peak >= e * 1.04 && x.c > e * 1.015) armed = true; }
  }
  const last = t.after[t.after.length - 1]; return last ? size * (last.c * 0.998 / e - 1) - 0.02 : 0;
}
const ok = out.filter(t => !t.err && t.after?.length);
console.log('usable', ok.length, 'errors', out.filter(t => t.err).map(t => t.coin + ':' + t.err).join(', '));
const sum = (A, f) => { const v = A.map(f); return {n: A.length, wins: v.filter(x => x > 0).length, usd: +v.reduce((a, b) => a + b, 0).toFixed(2), avg: A.length ? +(v.reduce((a, b) => a + b, 0) / A.length).toFixed(2) : 0}; };
const down = ok.filter(t => t.h < 40), up = ok.filter(t => t.h >= 40), dayDown = ok.filter(t => t.d != null && t.d < 40);
console.log('UP market (hour breadth 40%+), current rules', JSON.stringify(sum(up, t => sim(t))));
console.log('DOWN market (hour breadth <40%), current rules', JSON.stringify(sum(down, t => sim(t))));
console.log('DOWN by day average <40%, current rules', JSON.stringify(sum(dayDown, t => sim(t))));
const V = {
  'stop max -8%': [down, t => sim(t, {cap: 8})],
  'stop max -6%': [down, t => sim(t, {cap: 6})],
  'no chase: <=10% over 4h high': [down.filter(t => t.over4h <= 10), t => sim(t)],
  'no chase: <=20% over 4h high': [down.filter(t => t.over4h <= 20), t => sim(t)],
  'up from 6h low <=30%': [down.filter(t => t.up6 <= 30), t => sim(t)],
  'liquidity $200K+ (today)': [down.filter(t => t.liq >= 2e5), t => sim(t)],
  'liquidity $500K+ (today)': [down.filter(t => t.liq >= 5e5), t => sim(t)],
  'confidence 75+': [down.filter(t => t.conf >= 75), t => sim(t)],
  'confidence 85+': [down.filter(t => t.conf >= 85), t => sim(t)],
  'chase<=10 + stop -8%': [down.filter(t => t.over4h <= 10), t => sim(t, {cap: 8})],
  'chase<=10 + liq200K + stop -8%': [down.filter(t => t.over4h <= 10 && t.liq >= 2e5), t => sim(t, {cap: 8})],
  'half size ($5)': [down, t => sim(t, {size: 5})],
};
for (const [k, [A, f]] of Object.entries(V)) console.log('  DOWN variant', k, JSON.stringify(sum(A, f)));
for (const t of down) console.log(' d', t.coin, ct(t.at), 'breadth', Math.round(t.h) + '%', 'conf', t.conf, 'over4h', t.over4h.toFixed(1), 'up6', t.up6.toFixed(0), 'liq', Math.round(t.liq / 1e3) + 'K', 'stop', ((1 - t.stop / t.px) * 100).toFixed(1), 'sim', sim(t).toFixed(2), 's8', sim(t, {cap: 8}).toFixed(2), 'paper', t.paper, t.funded ? 'FUNDED' : '');
