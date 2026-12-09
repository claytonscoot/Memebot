// Read-only (owner Dec 9 "I don't think 3% is correct"): real round-trip cost per closed trade with fee records.
const S = 'https://memebot-live-bots.onrender.com/state/';
const get = async u => { try { const r = await fetch(u); return r.ok ? await r.json() : null; } catch (e) { return null; } };
const H = await get(S + 'audit-data/history.json');
const scr = await get('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json?t=' + Date.now());
const mcBy = {}; for (const c of scr?.coins || []) if (!mcBy[c.symbol] || c.safe) mcBy[c.symbol] = c.mcap;
const T = (H.trades || []).filter(t => t.fees && !t.costUnknown);
// group sale records into positions by coin+entry
const P = new Map(); for (const t of T) { const k = t.coin + '|' + t.entry; const g = P.get(k) || {coin: t.coin, cap: t.capIn ?? t.cost, buy: null, sells: []}; if (t.fees.buyOver != null && !g.buy) { g.buy = t.fees; g.cap = t.capIn ?? t.cost; } g.sells.push(t); P.set(k, g); }
const rows = [];
for (const g of P.values()) { if (!g.buy || !(g.cap > 0)) continue;
  const sellUnder = g.sells.reduce((a, t) => a + (t.fees.sellUnder || 0), 0), sellFee = g.sells.reduce((a, t) => a + (t.fees.sellFee || 0), 0), sellVal = g.sells.reduce((a, t) => a + t.out + (t.fees.sellUnder || 0) + (t.fees.sellFee || 0), 0);
  const buyPct = (g.buy.buyOver + (g.buy.buyFee || 0)) / g.cap * 100, sellPct = sellVal > 0 ? (sellUnder + sellFee) / sellVal * 100 : null;
  const coin = String(g.coin).replace(/ \(.*\)$/, ''); rows.push({coin, mc: mcBy[coin] ?? null, cap: g.cap, buyPct, sellPct, rt: buyPct + (sellPct ?? 0), rent: g.buy.rent || 0}); }
const med = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; }, avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const show = (name, R) => { const f = x => x == null ? '-' : x.toFixed(2) + '%'; console.log(name, 'n', R.length, '| buy median', f(med(R.map(r => r.buyPct))), 'avg', f(avg(R.map(r => r.buyPct))), '| sell median', f(med(R.filter(r => r.sellPct != null).map(r => r.sellPct))), 'avg', f(avg(R.filter(r => r.sellPct != null).map(r => r.sellPct))), '| ROUND TRIP median', f(med(R.map(r => r.rt))), 'avg', f(avg(R.map(r => r.rt))), 'worst', f(Math.max(...R.map(r => r.rt))), '| rent $', R.reduce((a, r) => a + r.rent, 0).toFixed(2)); };
show('ALL', rows); show('MC under $3M', rows.filter(r => r.mc != null && r.mc < 3e6)); show('MC $3-10M', rows.filter(r => r.mc >= 3e6 && r.mc < 1e7)); show('MC $10M+', rows.filter(r => r.mc >= 1e7)); show('MC unknown', rows.filter(r => r.mc == null));
for (const r of rows) console.log(' ', r.coin, r.mc ? (r.mc / 1e6).toFixed(1) + 'M' : '?', '$' + r.cap.toFixed(2), 'buy', r.buyPct.toFixed(2), 'sell', r.sellPct?.toFixed(2), 'rt', r.rt.toFixed(2));
// failed-transaction fees from the audit
const A = await get(S + 'audit-data/audit.json'); console.log('AUDIT', JSON.stringify({fees: A?.fees, failed: A?.failedFees ?? A?.failed, trades: A?.trades}).slice(0, 400));
