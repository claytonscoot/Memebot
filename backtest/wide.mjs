// Wide scan: many more coins, three strategy families, full cost model, stop on every buy.
// Read-only public price data. No wallet, no trades.
import fs from 'node:fs';
const JUP = 'https://lite-api.jup.ag', GT = 'https://api.geckoterminal.com/api/v2';
const OUT = process.argv[2] || 'wide.json';
const MAX_COINS = Number(process.env.MAX_COINS || 70), BUDGET = Number(process.env.BUDGET_MIN || 24) * 60e3;
const T0 = Date.now(), BIG = process.env.MODE === 'big'; // big = established Solana tokens of any age and size
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, {headers: {accept: 'application/json'}}); if (r.status === 429) { await sleep(8000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); }
    catch (e) { if (i === tries - 1) throw e; await sleep(2000); }
  }
  throw new Error('rate limited');
}
const out = {at: new Date().toISOString(), skipped: {}, lists: {}};
const skip = r => out.skipped[r] = (out.skipped[r] || 0) + 1;

// 1. candidates from every Jupiter list we can reach
const pool = new Map();
for (const l of ['toptrending', 'toporganicscore', 'toptraded']) for (const w of BIG ? ['24h', '6h', '1h'] : ['1h', '6h', '24h']) {
  try { const a = await j(`${JUP}/tokens/v2/${l}/${w}?limit=100`); out.lists[l + '/' + w] = a.length; for (const t of a) pool.set(t.id, t); } catch (e) { out.lists[l + '/' + w] = 'err ' + e.message; }
}
if (BIG) for (const q of ['BONK', 'WIF', 'POPCAT', 'JUP', 'RAY', 'PYTH', 'JTO', 'ORCA', 'W', 'RENDER', 'HNT', 'TRUMP', 'PENGU', 'FARTCOIN', 'MEW', 'BOME', 'GIGA', 'MOODENG', 'PNUT', 'GOAT', 'AI16Z', 'ZEUS', 'DRIFT', 'KMNO', 'TNSR', 'CLOUD', 'MOBILE', 'SAMO', 'MEW', 'SPX']) { try { for (const t of (await j(`${JUP}/tokens/v2/search?query=${q}`)).filter(t => t.isVerified).slice(0, 2)) pool.set(t.id, t); } catch (e) {} await sleep(200); }
if (!BIG) try { const a = await j(`${JUP}/tokens/v2/recent?limit=100`); out.lists.recent = a.length; for (const t of a) pool.set(t.id, t); } catch (e) { out.lists.recent = 'err ' + e.message; }
out.scanned = pool.size;
const STABLE = BIG ? /^(USDC|USDT|SOL|WSOL|JITOSOL|MSOL|BSOL|JUPSOL|INF|USDS|PYUSD|USD1|EURC|USDG|USDE|FDUSD|DAI|PAXG|XAUT|JLP|WBTC|CBBTC|ETH|WETH|HSOL|BBSOL|DSOL|VSOL|BNSOL)$/i : /^(USDC|USDT|SOL|WSOL|JUP|JITOSOL|MSOL|BSOL|USDS|PYUSD|WBTC|CBBTC|ETH|WETH|JLP|INF|USD1|EURC)$/i;
const vol = t => (t.stats24h?.buyVolume || 0) + (t.stats24h?.sellVolume || 0);
const safe = [];
for (const t of pool.values()) {
  const age = (Date.now() - Date.parse(t.firstPool?.createdAt || t.createdAt || 0)) / 864e5;
  if (STABLE.test(t.symbol || '')) { skip('Not a memecoin'); continue; }
  if ((t.liquidity || 0) < (BIG ? 300000 : 20000)) { skip(BIG ? 'Liquidity under $300K' : 'Liquidity under $20K'); continue; }
  if ((t.holderCount || 0) < 500) { skip('Under 500 holders'); continue; }
  if (!(age >= 2)) { skip('Under 2 days old (not enough history)'); continue; }
  if (age > 180 && !BIG) { skip('Older than 6 months'); continue; }
  if ((t.audit?.topHoldersPercentage ?? 100) > 40) { skip('Top 10 wallets hold over 40%'); continue; }
  if (!(t.audit?.mintAuthorityDisabled && t.audit?.freezeAuthorityDisabled)) { skip('Mint or freeze still on'); continue; }
  if (String(t.organicScoreLabel || '').toLowerCase() === 'low') { skip('Mostly bot trading'); continue; }
  if ((t.mcap || 0) > 100e6 && !BIG) { skip('Over $100M market cap'); continue; }
  if (BIG && (t.mcap || 0) < 20e6) { skip('Under $20M (covered by the memecoin scan)'); continue; }
  safe.push({mint: t.id, symbol: t.symbol, mcap: Math.round(t.mcap || 0), liq: Math.round(t.liquidity || 0), holders: t.holderCount, ageDays: +age.toFixed(1), vol24h: Math.round(vol(t)), verified: !!t.isVerified});
}
out.safeCount = safe.length;
const picked = [];
for (const c of safe.sort((a, b) => b.vol24h - a.vol24h)) {
  if (picked.length >= MAX_COINS) break;
  try {
    const twins = (await j(`${JUP}/tokens/v2/search?query=${encodeURIComponent(c.symbol)}`)).filter(o => o.id !== c.mint && String(o.symbol).toUpperCase() === String(c.symbol).toUpperCase());
    if (twins.find(o => (o.liquidity || 0) > c.liq || o.isVerified && !c.verified)) { skip('Copycat of a bigger coin'); continue; }
  } catch (e) {}
  picked.push(c); await sleep(250);
}
console.log('scanned', out.scanned, 'safe', safe.length, 'picked', picked.length, JSON.stringify(out.skipped));

// 2. candles (cached between runs)
const CACHE = process.env.CACHE || 'candles.json';
let data = [];
if (fs.existsSync(CACHE)) { data = JSON.parse(fs.readFileSync(CACHE, 'utf8')); picked.length = 0; console.log('using cached candles', data.length); }
for (const k of picked) {
  if (Date.now() - T0 > BUDGET) { skip('Out of time'); continue; }
  try {
    const p = await j(`${GT}/networks/solana/tokens/${k.mint}/pools?page=1`); await sleep(2100);
    const addr = p.data?.[0]?.attributes?.address; if (!addr) { skip('No price history'); continue; }
    let raw = [], before = null;
    for (let pg = 0; pg < 3; pg++) {
      const d = await j(`${GT}/networks/solana/pools/${addr}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token=base` + (before ? `&before_timestamp=${before}` : ''));
      const l = d.data?.attributes?.ohlcv_list || []; if (!l.length) break; raw.push(...l); before = l.at(-1)[0]; await sleep(2100); if (l.length < 1000) break;
    }
    const c = [...new Map(raw.map(x => [x[0], x])).values()].sort((a, b) => a[0] - b[0]).map(([t, o, h, l, cl, v]) => ({t, o, h, l, c: cl, v}));
    if (c.length < 576) { skip('Under 2 days of candles'); continue; }
    data.push({...k, c}); console.log('got', k.symbol, c.length);
  } catch (e) { skip('Price data error'); }
}

fs.writeFileSync(CACHE, JSON.stringify(data));
// 3. strategies. Costs per side: swap fee + 0.3% slippage + pool price impact. $0.04 network per swap, $0.30 rent per coin.
const SIZE = 5, NET = 0.04, RENT = 0.30, DAY = 288;
const MODE = {jupiter: 0, phantom: 0.0085};
const RULES = [];
for (const dip of [0.2, 0.3, 0.4, 0.5]) for (const tp of [0.15, 0.3, 0.5]) for (const sl of [0.15, 0.25]) RULES.push({kind: 'dip', dip, tp, sl});
for (const K of [3, 5, 10]) for (const trail of [0.15, 0.25]) for (const tp of [0, 0.3]) RULES.push({kind: 'volup', K, trail, tp});
for (const K of [5, 10]) for (const drop of [0.05, 0.1]) for (const tp of [0.15, 0.3]) RULES.push({kind: 'climax', K, drop, tp, sl: 0.15});
for (const r of [...RULES]) for (const mh of [4, 24, 72]) RULES.push({...r, mh});
// research-thread specs (5-min approximations; no 1-min candles, buy/sell counts or holder history available)
for (const drop of [0.06, 0.08, 0.1, 0.15]) for (const tp of [0.08, 0.1, 0.12, 0.15]) RULES.push({kind: 'specA', drop, tp, sl: 0.06, trail: 0.03, arm: 0.06, mh: 4});
for (const K of [3, 5]) RULES.push({kind: 'specB', K, tp: 0.12, sl: 0.07, trail: 0.04, arm: 0.08, mh: 4});
// 1h cup and handle, only when the 1-day trend is up
for (const W of [24, 48]) { for (const [tp, sl] of [[0.05, 0.05], [0.1, 0.05], [0.1, 0.1], [0.2, 0.1]]) RULES.push({kind: 'hcup', W, tp, sl, mh: 4}); for (const trail of [0.15, 0.25]) RULES.push({kind: 'hcup', W, trail}); RULES.push({kind: 'hcup', W, tp: 0.3, sl: 0.15, mh: 72}); }
// quick scalps: in and out within 20 minutes, fixed small target and stop
for (const K of [3, 5, 10]) for (const tp of [0.05, 0.1, 0.2]) for (const sl of [0.05, 0.1]) RULES.push({kind: 'volup', K, tp, sl, mh: 4, fixed: true});
for (const dip of [0.1, 0.15, 0.2]) for (const tp of [0.05, 0.1]) for (const sl of [0.05, 0.1]) RULES.push({kind: 'dip', dip, tp, sl, mh: 4, win: 12});
// same quick scalps split by trend: only when 1h and 1d are both up, or only when the 1d trend is down
for (const r of RULES.filter(r => r.mh === 4 && (r.fixed || r.win))) for (const trend of ['up', 'down']) RULES.push({...r, trend});
const label0 = r => r.kind === 'dip' ? `limit buy ${r.dip * 100}% below the 24h high, sell +${r.tp * 100}%, stop −${r.sl * 100}%`
  : r.kind === 'volup' ? `volume spike ${r.K}× normal on a green candle, trailing stop ${r.trail * 100}%` + (r.tp ? `, sell +${r.tp * 100}%` : '')
  : `panic-sell candle (down ${r.drop * 100}%+ on ${r.K}× volume), buy the bounce, sell +${r.tp * 100}%, stop −${r.sl * 100}%`;
const label = r => (r.kind === 'specA' ? `Spec A dip-bounce: ${r.drop * 100}% drop from 30-min high, sell +${r.tp * 100}%, stop −6%, trail 3% after +6%` : r.kind === 'specB' ? `Spec B volume breakout ${r.K}× hourly average, sell +12%, stop −7%, trail 4% after +8%` : r.kind === 'hcup' ? `1h cup-and-handle breakout (${r.W / 24}-day cup) while the daily trend is up, ` + (r.trail ? `trailing stop ${r.trail * 100}%` : `sell +${r.tp * 100}%, stop −${r.sl * 100}%`) : r.fixed ? `volume spike ${r.K}× normal on a green candle, sell +${r.tp * 100}%, stop −${r.sl * 100}%` : r.win ? `limit buy ${r.dip * 100}% below the 1h high, sell +${r.tp * 100}%, stop −${r.sl * 100}%` : label0(r)) + (r.trend === 'up' ? ', only when 1h and 1d trend up' : r.trend === 'down' ? ', only when 1d trend down' : '') + (r.mh ? `, sell anyway after ${r.mh < 12 ? r.mh * 5 + " min" : r.mh / 12 + "h"}` : "");

// Cup and handle on 1-hour bars (built from 5-min candles). Cup = W hourly bars: rounded dip 12-50% deep, right side back within 8% of the rim.
// Handle = last 3-6 hourly bars, shallow pullback in the upper half of the cup. Breakout = hourly close above handle high and rim on 1.5x handle volume.
function cupAt(c, k, W) {
  for (const H of [3, 6]) {
    const hs = k - H, cs = hs - W; if (cs < 0) continue;
    const cupC = c.slice(cs, hs), hand = c.slice(hs, k), third = Math.floor(W / 3);
    const left = Math.max(...cupC.slice(0, third).map(x => x.h)), bottom = Math.min(...cupC.slice(third, 2 * third).map(x => x.l)), right = Math.max(...cupC.slice(2 * third).map(x => x.h));
    const depth = (left - bottom) / left;
    if (depth < 0.12 || depth > 0.5 || right < left * 0.92) continue;
    if (Math.min(...cupC.slice(0, third).map(x => x.l)) < bottom * 1.03 || Math.min(...cupC.slice(2 * third).map(x => x.l)) < bottom * 1.03) continue;
    const hHigh = Math.max(...hand.map(x => x.h)), hLow = Math.min(...hand.map(x => x.l)), pull = (hHigh - hLow) / hHigh;
    if (pull < 0.02 || pull > depth / 3 || hLow < bottom + (left - bottom) / 2) continue;
    const vAvg = hand.reduce((a, x) => a + (x.v || 0), 0) / H, b = c[k];
    if (vAvg > 0 && b.c > hHigh && b.c > left && (b.v || 0) > 1.5 * vAvg) return true;
  }
  return false;
}
const hcache = new Map(), hicache = new Map();
// highest high of the previous w candles, for every index (monotonic deque, computed once per coin and window)
function highs(c, w) {
  const m = hicache.get(c) || {}; if (m[w]) return m[w];
  const out = new Float64Array(c.length), dq = [];
  for (let i = 0; i < c.length; i++) {
    while (dq.length && dq[0] < i - w) dq.shift();
    out[i] = dq.length ? c[dq[0]].h : 0;
    while (dq.length && c[dq.at(-1)].h <= c[i].h) dq.pop();
    dq.push(i);
  }
  m[w] = out; hicache.set(c, m); return out;
}
function hourSignals(c, W) {
  const key = c, m = hcache.get(key) || {}; if (m[W]) return m[W];
  const hb = []; for (let i = 0; i + 12 <= c.length; i += 12) { const s = c.slice(i, i + 12); hb.push({o: s[0].o, h: Math.max(...s.map(x => x.h)), l: Math.min(...s.map(x => x.l)), c: s[11].c, v: s.reduce((a, x) => a + (x.v || 0), 0)}); }
  const sig = new Set();
  for (let k = W + 6; k < hb.length; k++) {
    const i = (k + 1) * 12; // first 5-min candle after hourly bar k closes
    const now = c[i - 1]?.c, d1 = c[i - 1 - 288]?.c, d2 = c[i - 1 - 576]?.c;
    const dailyUp = d1 && now > d1 && (!d2 || now > d2); // 1-day trend moving up
    if (dailyUp && cupAt(hb, k, W)) sig.add(i);
  }
  m[W] = sig; hcache.set(key, m); return sig;
}
function run(c, r, from, to, liq, fee, extra = 0) {
  const SIDE = fee + extra / 2 + 0.003 + SIZE / (Math.max(liq || 0, 5000) / 2 + SIZE);
  let pos = null, wait = 0; const tr = [], days = {};
  const close = (px, t) => { const p = SIZE * (1 - SIDE) / pos.entry * px * (1 - SIDE) - SIZE - 2 * NET; tr.push(p); const d = new Date(t * 1000).toISOString().slice(0, 10); days[d] = (days[d] || 0) + p; pos = null; };
  let vsum = 0; const vwin = DAY; // rolling 24h average volume
  for (let i = Math.max(0, from - vwin); i < from; i++) vsum += c[i].v || 0;
  for (let i = from; i < to; i++) {
    const x = c[i];
    if (i >= DAY + 1) {
      if (pos) {
        // stop uses the peak up to the previous candle (we can't know if this candle's high came before its low)
        const armed = pos.trail && (!pos.arm || pos.peak >= pos.entry * (1 + pos.arm));
        const stop = armed ? Math.max(pos.peak * (1 - pos.trail), pos.hard) : pos.hard, tp = pos.tp;
        pos.peak = Math.max(pos.peak, x.h);
        if (x.l <= stop) close(Math.min(stop, x.o) * 0.99, x.t); else if (x.h >= tp) close(Math.max(tp, x.o), x.t); else if (r.mh && i - pos.at >= r.mh) close(x.c, x.t);
        if (!pos) wait = i + 6;
      } else if (i >= wait) {
        const up1h = c[i - 1].c > c[i - 13].c, up1d = c[i - 1].c > c[i - 1 - DAY].c;
        if (r.trend === 'up' && !(up1h && up1d)) { /* skip */ } else if (r.trend === 'down' && up1d) { /* skip */ } else
        if (r.kind === 'specA') {
          // dip-bounce: 24h change better than -25%, price above 4h average; 30-min high to low drop >= r.drop, last close 1.5%+ off that low
          const p = c[i - 1], d24 = p.c / c[i - 1 - DAY].c - 1; let avg4 = 0; for (let k = i - 48; k < i; k++) avg4 += c[k].c; avg4 /= 48;
          let hi = 0, lo = Infinity; for (let k = i - 6; k < i; k++) { hi = Math.max(hi, c[k].h); lo = Math.min(lo, c[k].l); }
          if (d24 > -0.25 && p.c > avg4 && lo <= hi * (1 - r.drop) && p.c >= lo * 1.015) { const e = x.o; pos = {entry: e, peak: e, hard: e * (1 - r.sl), tp: e * (1 + r.tp), trail: r.trail, arm: r.arm, at: i}; }
        } else if (r.kind === 'specB') {
          // volume breakout: last 5-min volume >= K x the past hour's average 5-min volume, price +3% to +12% in that candle
          const p = c[i - 1]; let va = 0; for (let k = i - 13; k < i - 1; k++) va += c[k].v || 0; va /= 12; const ch = p.c / p.o - 1;
          if (va > 0 && (p.v || 0) >= r.K * va && ch >= 0.03 && ch <= 0.12) { const e = x.o; pos = {entry: e, peak: e, hard: e * (1 - r.sl), tp: e * (1 + r.tp), trail: r.trail, arm: r.arm, at: i}; }
        } else if (r.kind === 'hcup') {
          if (hourSignals(c, r.W).has(i)) { const e = x.o; pos = r.trail ? {entry: e, peak: e, trail: r.trail, hard: e * (1 - r.trail), tp: Infinity, at: i} : {entry: e, peak: e, hard: e * (1 - r.sl), tp: e * (1 + r.tp), at: i}; }
        } else if (r.kind === 'dip') {
          const hi = highs(c, r.win || DAY)[i];
          const lim = hi * (1 - r.dip);
          if (x.l <= lim) { const e = Math.min(lim, x.o); pos = {entry: e, peak: e, hard: e * (1 - r.sl), tp: e * (1 + r.tp), at: i}; }
        } else {
          const p = c[i - 1], avg = vsum / vwin;
          const spike = avg > 0 && (p.v || 0) > r.K * avg;
          if (r.kind === 'volup' && spike && p.c > p.o * 1.03) { const e = x.o; pos = r.fixed ? {entry: e, peak: e, hard: e * (1 - r.sl), tp: e * (1 + r.tp), at: i} : {entry: e, peak: e, trail: r.trail, hard: e * (1 - r.trail), tp: r.tp ? e * (1 + r.tp) : Infinity, at: i}; }
          if (r.kind === 'climax' && spike && p.c < p.o * (1 - r.drop)) { const e = x.o; pos = {entry: e, peak: e, hard: e * (1 - r.sl), tp: e * (1 + r.tp), at: i}; }
        }
      }
    }
    vsum += (x.v || 0) - (c[i - vwin]?.v || 0);
  }
  if (pos) close(c[to - 1].c, c[to - 1].t);
  if (tr.length) tr[0] -= RENT;
  let eq = 0, pk = 0, dd = 0; for (const t of tr) { eq += t; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  return {pnl: tr.reduce((a, b) => a + b, 0), n: tr.length, w: tr.filter(t => t > 0).length, gw: tr.filter(t => t > 0).reduce((a, b) => a + b, 0), gl: -tr.filter(t => t < 0).reduce((a, b) => a + b, 0), dd, days};
}
out.size = SIZE; out.costs = 'per side: swap fee (0 Jupiter / 0.85% Phantom) + 0.3% slippage + pool price impact; $0.04 network per swap; $0.30 token-account rent per coin; stops fill 1% worse';
out.coins = data.map(d => ({symbol: d.symbol, mint: d.mint, liq: d.liq, holders: d.holders, ageDays: d.ageDays, vol24h: d.vol24h, days: +(d.c.length / DAY).toFixed(1)}));
out.modes = {};
const r2 = v => +v.toFixed(2);
for (const [m, fee] of Object.entries(MODE)) {
  const res = RULES.map(r => {
    const a = {pnl: 0, n: 0, w: 0}, b = {pnl: 0, n: 0, w: 0, gw: 0, gl: 0, extraFee: 0, dd: 0}, strict = {pnl: 0, n: 0}, per = [], days = {};
    for (const d of data) {
      const h = Math.floor(d.c.length / 2), x = run(d.c, r, DAY + 1, h, d.liq, fee), y = run(d.c, r, h, d.c.length, d.liq, fee);
      for (const k of ['pnl', 'n', 'w']) { a[k] += x[k]; b[k] += y[k]; }
      b.gw += y.gw; b.gl += y.gl; b.dd = Math.max(b.dd, y.dd); b.extraFee += run(d.c, r, h, d.c.length, d.liq, fee, 0.005).pnl;
      if (d.liq >= 150000 && d.mcap >= 1e6 && d.mcap <= 50e6) { strict.pnl += y.pnl; strict.n += y.n; }
      for (const s of [x, y]) for (const [dd, v] of Object.entries(s.days)) days[dd] = (days[dd] || 0) + v;
      per.push({symbol: d.symbol, mint: d.mint, first: r2(x.pnl), second: r2(y.pnl), n1: x.n, n2: y.n});
    }
    // pick coins on the first half only (made money there with 2+ trades), then grade those coins on the second half
    const chosen = per.filter(p => p.first > 0 && p.n1 >= 2);
    const chosenSecond = chosen.reduce((s, p) => s + p.second, 0);
    const dv = Object.values(days);
    return {rule: label(r), kind: r.kind, first: {pnl: r2(a.pnl), trades: a.n, wins: a.w}, second: {pnl: r2(b.pnl), trades: b.n, wins: b.w, profitFactor: b.gl ? r2(b.gw / b.gl) : null, withHalfPctMoreFees: r2(b.extraFee), worstCoinDrawdown: r2(b.dd)}, secondStrictCoins: {pnl: r2(strict.pnl), trades: strict.n},
      worstDay: r2(Math.min(0, ...dv)), tradesPerDay: +((a.n + b.n) / Math.max(1, dv.length ? Object.keys(days).length : 1)).toFixed(1), perDayAvg: r2(dv.reduce((s, v) => s + v, 0) / Math.max(1, dv.length)),
      coinPick: {coins: chosen.length, secondHalf: r2(chosenSecond), stillPositive: chosen.filter(p => p.second > 0).length, list: chosen.map(p => p.symbol)}, per};
  });
  const both = r => r.first.pnl > 0 && r.second.pnl > 0;
  res.sort((x, y) => (both(y) - both(x)) || ((y.first.pnl + y.second.pnl) - (x.first.pnl + x.second.pnl)));
  const pick = [...res].sort((x, y) => y.first.pnl - x.first.pnl)[0];
  out.modes[m] = {pickedOnFirstHalf: pick.rule, itsSecondHalf: pick.second, positiveBothHalves: res.filter(both).map(r => r.rule),
    coinPickPositive: res.filter(r => r.coinPick.secondHalf > 0).map(r => ({rule: r.rule, ...r.coinPick, list: undefined})), results: res};
  // per coin: which coins made money in both halves under at least 3 rules (robust coins)
  const cs = {};
  for (const r of res) for (const p of r.per) { const s = cs[p.symbol] ||= {symbol: p.symbol, mint: p.mint, bothRules: 0}; if (p.first > 0 && p.second > 0 && p.n1 + p.n2 >= 3) s.bothRules++; }
  out.modes[m].robustCoins = Object.values(cs).filter(s => s.bothRules >= 3).sort((a, b) => b.bothRules - a.bothRules);
  console.log(m, 'pick', pick.rule, JSON.stringify(pick.second), 'both', out.modes[m].positiveBothHalves.length);
}
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
