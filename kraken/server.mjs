// Kraken PAPER bot (owner request Dec 7 2026). Runs on its OWN free Render service, never inside memebot-live-bots,
// so it cannot use the Solana bots' memory, CPU or Jupiter/Solana request limits. No npm packages: Node built-ins only.
//
// SAFETY: this file has NO Kraken order code. Real STOCK orders live only in alpaca-live.mjs and run only with STOCK_LIVE=on.
// (Original note:) this file has NO order-placing code at all. The optional Kraken key is used for two read-only calls
// (Balance, TradeBalance) so the dashboard can show the real Kraken account. Real trading needs new code + the owner's OK.
//
// Strategy (paper, v1 "kr-v1", untested on Kraken, that's what the paper run is for):
//   Coins: the 15 most-traded USD crypto pairs on Kraken (stablecoins and tokenized stocks left out), refreshed every 6 h.
//   Buy when: 1h trend up (close > EMA50 and EMA20 > EMA50) AND the last closed 15-min candle closes above the high of
//             the 8 candles before it (2-hour breakout) on at least 1.5x normal volume, and price is not stretched
//             (under EMA20(1h) + 3 x ATR(1h)).
//   Stop: just under the 2-hour low (low x 0.997), never more than -10%, never tighter than -1%.
//   Profit: sell a third at +2R (R = stop distance). Then the rest trails 2.5 x ATR(1h) under the highest price,
//           floored at entry +1.5% (break-even after costs). Stops are never widened. No averaging down. No time exits.
//   Size: 10% of paper equity per trade (min $5), as long as paper cash allows. No coin cap.
//   Costs: buys fill at the live ask +0.05%, sells at the live bid -0.05%, plus Kraken Pro's 0.40% taker fee each side.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {makeLive} from './alpaca-live.mjs';
import {R, R9, R10, sizeUsd, swingStopPct, swingStopPct9, decide, decide9, marketScore, PKG_ON, trailPct} from './mainrules.mjs';
import {startBase, basePage} from '../base/bot.mjs';

const PORT = Number(process.env.PORT || 10000);
const API = 'https://api.kraken.com';
const START_USD = Number(process.env.PAPER_START_USD || 100);
const FEE = Number(process.env.KRAKEN_TAKER_FEE || 0.004);
const SLIP = 0.0005;
const UNIVERSE_N = Number(process.env.KRAKEN_COINS || 15);
const STATE_KEY = 'kraken:paper:v1';
const STRAT = 'kr-v1';
const CRYPTO_ON = process.env.CRYPTO === 'on';
const STABLE = new Set(['USDT', 'USDC', 'DAI', 'PYUSD', 'USDG', 'RLUSD', 'USD1', 'TUSD', 'FDUSD', 'EUR', 'EURC', 'EURT', 'GBP', 'USDE', 'USDS', 'USDQ', 'USDR', 'UST', 'BUSD', 'PAXG', 'XAUT', 'AUD', 'CAD', 'CHF', 'JPY', 'ZUSD', 'USD']);

const now = () => Date.now();
const ctTime = (t = now()) => new Date(t).toLocaleString('en-US', {timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}) + ' CT';
const r2 = x => Math.round(x * 100) / 100;

// ---------- state ----------
let S = {strat: STRAT, startUsd: START_USD, cash: START_USD, pos: {}, closed: [], equity: [], log: [], startedAt: now()};
let universe = [];           // [{pair, alt, base, ws, vol24hUsd}]
const ticks = {};            // pair -> {bid, ask, last, t}
const candles = {};          // pair -> {m15: [...], h1: [...], t15, t60}
let real = null;             // real Kraken balance (only with a key)
const stats = {reqHour: 0, reqTotal: 0, errHour: 0, hourStart: now(), lastTick: 0, lastUniverse: 0, kvSaves: 0, kvSkips: 0, kvNote: ''};
const say = m => { const line = `${ctTime()} ${m}`; console.log(line); S.log.unshift(line); S.log.length = Math.min(S.log.length, 120); };

// ---------- Kraken HTTP (one request at a time, at most ~1/second, well under Kraken's public limit) ----------
let chain = Promise.resolve();
function kraken(path, {priv = false, body = ''} = {}) {
  const run = async () => {
    await new Promise(r => setTimeout(r, 1100));
    if (now() - stats.hourStart > 3600e3) { stats.hourStart = now(); stats.reqHour = 0; stats.errHour = 0; }
    stats.reqHour++; stats.reqTotal++;
    const opt = {signal: AbortSignal.timeout(15000), headers: {'user-agent': 'paper-bot/1'}};
    if (priv) {
      const nonce = String(now() * 1000);
      const post = `nonce=${nonce}${body ? '&' + body : ''}`;
      const sha = crypto.createHash('sha256').update(nonce + post).digest();
      const sig = crypto.createHmac('sha512', Buffer.from(process.env.KRAKEN_API_SECRET, 'base64')).update(Buffer.concat([Buffer.from(path), sha])).digest('base64');
      Object.assign(opt, {method: 'POST', body: post});
      Object.assign(opt.headers, {'API-Key': process.env.KRAKEN_API_KEY, 'API-Sign': sig, 'content-type': 'application/x-www-form-urlencoded'});
    }
    const res = await fetch(API + path, opt);
    const j = await res.json();
    if (j.error && j.error.length) throw new Error(j.error.join(', '));
    return j.result;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => { stats.errHour++; });
  return p;
}

// ---------- tiny Key Value client (RESP over TCP, no packages). Shares the free KV with the live bots, so it saves
// ONE small key and refuses to save when the store is over 85% full: the real bots' memory always comes first. ----------
function kvCmd(args) {
  const u = process.env.KV_URL ? new URL(process.env.KV_URL) : null;
  if (!u) return Promise.reject(new Error('no KV_URL'));
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(u.port || 6379), u.hostname);
    let buf = Buffer.alloc(0); const t = setTimeout(() => { sock.destroy(); reject(new Error('kv timeout')); }, 8000);
    const pre = u.password ? [['AUTH', ...(u.username ? [decodeURIComponent(u.username)] : []), decodeURIComponent(u.password)]] : [];
    const cmds = [...pre, args];
    sock.on('connect', () => { for (const c of cmds) sock.write(`*${c.length}\r\n` + c.map(a => { const b = Buffer.from(String(a)); return `$${b.length}\r\n${b}\r\n`; }).join('')); });
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      const replies = []; let i = 0;
      while (i < buf.length) {
        const nl = buf.indexOf('\r\n', i); if (nl < 0) break;
        const type = String.fromCharCode(buf[i]); const head = buf.slice(i + 1, nl).toString();
        if (type === '$') { const n = Number(head); if (n < 0) { replies.push(null); i = nl + 2; continue; } if (buf.length < nl + 2 + n + 2) break; replies.push(buf.slice(nl + 2, nl + 2 + n).toString()); i = nl + 2 + n + 2; }
        else if (type === '-') { replies.push(new Error(head)); i = nl + 2; }
        else { replies.push(head); i = nl + 2; }
      }
      if (replies.length >= cmds.length) { clearTimeout(t); sock.end(); const last = replies[cmds.length - 1]; last instanceof Error ? reject(last) : resolve(last); }
    });
    sock.on('error', e => { clearTimeout(t); reject(e); });
  });
}
async function save() {
  try {
    const info = await kvCmd(['INFO', 'memory']);
    const used = Number((/used_memory:(\d+)/.exec(info) || [])[1] || 0), max = Number((/maxmemory:(\d+)/.exec(info) || [])[1] || 0);
    if (max && used > 0.85 * max) { stats.kvSkips++; stats.kvNote = `not saved: store ${Math.round(used / max * 100)}% full (live bots first)`; return; }
    const keep = {...S, log: S.log.slice(0, 40), closed: S.closed.slice(0, 200), equity: S.equity.slice(-200), ...(S.stk ? {stk: {...S.stk, closed: S.stk.closed.slice(0, 200), equity: S.stk.equity.slice(-200)}} : {})};
    await kvCmd(['SET', STATE_KEY, JSON.stringify(keep)]);
    stats.kvSaves++; stats.kvNote = `saved ${ctTime()}${max ? `, store ${Math.round(used / max * 100)}% full` : ''}`;
  } catch (e) { stats.kvNote = 'save failed: ' + e.message; }
}
async function load() {
  try { const v = await kvCmd(['GET', STATE_KEY]); if (v) { const j = JSON.parse(v); if (j.strat === STRAT) { S = {...S, ...j}; say(`Loaded paper account: $${r2(equity())}`); } } }
  catch (e) { say('Could not load saved paper account (' + e.message + '), starting fresh'); }
}

// ---------- indicators ----------
const ema = (xs, n) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs.slice(1)) e = x * k + e * (1 - k); return e; };
function atr(c, n = 14) { const tr = []; for (let i = 1; i < c.length; i++) tr.push(Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c))); const s = tr.slice(-n); return s.reduce((a, b) => a + b, 0) / s.length; }
const parseOhlc = rows => rows.map(r => ({t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[6]}));

// ---------- market data ----------
async function refreshUniverse() {
  const pairs = await kraken('/0/public/AssetPairs');
  const usd = Object.entries(pairs).filter(([, p]) => (p.quote === 'ZUSD' || p.quote === 'USD') && p.status === 'online' && !/\.d$/.test(p.altname) && (p.aclass_base || 'currency') === 'currency' && p.wsname)
    .map(([pair, p]) => ({pair, alt: p.altname, ws: p.wsname, base: p.wsname.split('/')[0]})).filter(p => !STABLE.has(p.base));
  const t = await kraken('/0/public/Ticker?pair=' + usd.map(p => p.pair).join(','));
  for (const p of usd) { const x = t[p.pair]; p.vol24hUsd = x ? +x.v[1] * +x.p[1] : 0; }
  usd.sort((a, b) => b.vol24hUsd - a.vol24hUsd);
  universe = usd.slice(0, UNIVERSE_N);
  stats.lastUniverse = now();
  say('Watching: ' + universe.map(p => p.base).join(', '));
}
async function refreshTicks() {
  const set = new Set([...universe.map(p => p.pair), ...Object.keys(S.pos).filter(k => !k.endsWith(':last'))]);
  if (!set.size) return;
  const t = await kraken('/0/public/Ticker?pair=' + [...set].join(','));
  for (const [k, x] of Object.entries(t)) ticks[k] = {ask: +x.a[0], bid: +x.b[0], last: +x.c[0], t: now()};
  stats.lastTick = now();
}
async function refreshCandles(p) {
  const c = candles[p.pair] ||= {};
  if (!c.t15 || now() - c.t15 > 15 * 60e3) { const r = await kraken(`/0/public/OHLC?pair=${p.pair}&interval=15`); c.m15 = parseOhlc(Object.values(r).find(Array.isArray)).slice(-120); c.t15 = now(); }
  if (!c.t60 || now() - c.t60 > 60 * 60e3) { const r = await kraken(`/0/public/OHLC?pair=${p.pair}&interval=60`); c.h1 = parseOhlc(Object.values(r).find(Array.isArray)).slice(-120); c.t60 = now(); }
}

// ---------- paper trading ----------
// A "book" is one paper account: crypto (S itself) or stocks (S.stk). Same rules for both, each with its own costs.
const CRYPTO = () => S;
function equity(B = S) { let e = B.cash; for (const [k, p] of Object.entries(B.pos)) if (!k.endsWith(':last')) e += p.qty * (ticks[k]?.bid || p.entry); return e; }
function signal(p) {
  const c = candles[p.pair]; if (!c?.m15 || !c?.h1 || c.h1.length < 60 || c.m15.length < 30) return {ok: false, why: 'not enough candles'};
  const h1 = c.h1.slice(0, -1), m15 = c.m15.slice(0, -1);        // last row is the still-open candle
  const closes = h1.map(x => x.c); const e20 = ema(closes.slice(-80), 20), e50 = ema(closes.slice(-120), 50);
  const last = m15[m15.length - 1], prev = m15.slice(-9, -1), volAvg = m15.slice(-21, -1).reduce((a, b) => a + b.v, 0) / 20;
  const hi = Math.max(...prev.map(x => x.h)), lo = Math.min(...prev.map(x => x.l)), a1 = atr(h1);
  const trend = closes[closes.length - 1] > e50 && e20 > e50, brk = last.c > hi, vol = last.v >= 1.5 * volAvg, stretched = last.c > e20 + 3 * a1;
  const why = !trend ? '1h trend not up' : !brk ? 'no 2-hour breakout' : !vol ? 'volume too low' : stretched ? 'too stretched' : '';
  return {ok: !why, why: why || 'BUY', lo, a1, candleT: last.t};
}
function buy(p, sig, B = S) {
  const t = ticks[p.pair]; if (!t) return;
  if (B.pos[p.pair]) return;
  if (B.pos[p.pair + ':last'] === sig.candleT) return;
  const fee0 = B.fee ?? FEE, slip = B.slip ?? SLIP;
  const eq = equity(B); const usd = Math.min(B.cash, Math.max(5, eq * 0.10));
  if (usd < 5) return;
  const px = t.ask * (1 + slip), fee = usd * fee0, qty = (usd - fee) / px;
  let stop = sig.lo * 0.997; stop = Math.max(stop, px * 0.90); stop = Math.min(stop, px * 0.99);
  const R = px - stop;
  B.cash -= usd;
  B.pos[p.pair] = {base: p.base, entry: px, qty, cost: usd, stop, tp1: px + 2 * R, tp1Done: false, high: px, a1: sig.a1, at: now(), candleT: sig.candleT};
  say(`PAPER BUY ${p.base} $${r2(usd)} at ${px} (stop ${(stop / px * 100 - 100).toFixed(1)}%, first target +${(2 * R / px * 100).toFixed(1)}%)`);
}
function sell(pair, frac, why, B = S) {
  const pos = B.pos[pair]; const t = ticks[pair]; if (!pos || !t) return;
  const fee0 = B.fee ?? FEE, slip = B.slip ?? SLIP;
  const qty = pos.qty * frac, px = t.bid * (1 - slip), gross = qty * px, fee = gross * fee0, got = gross - fee;
  const costPart = pos.cost * (qty / pos.qty);
  B.cash += got; pos.qty -= qty; pos.cost -= costPart;
  const pnl = got - costPart;
  B.closed.unshift({base: pos.base, pair, at: now(), heldMin: Math.round((now() - pos.at) / 60e3), entry: pos.entry, exit: px, usdIn: r2(costPart), pnl: r2(pnl), pct: r2(pnl / costPart * 100), why});
  B.closed.length = Math.min(B.closed.length, 300);
  say(`PAPER SELL ${pos.base} ${frac < 1 ? Math.round(frac * 100) + '% ' : ''}at ${px}: ${pnl >= 0 ? '+' : ''}$${r2(pnl)} (${why})`);
  if (frac >= 1 || pos.qty * px < 0.5) { B.pos[pair + ':last'] = pos.candleT; delete B.pos[pair]; }
}
function manage(B = S) {
  for (const [pair, pos] of Object.entries(B.pos)) {
    if (pair.endsWith(':last')) continue;
    const t = ticks[pair]; if (!t) continue;
    const bid = t.bid; pos.high = Math.max(pos.high, bid);
    if (!pos.tp1Done && bid >= pos.tp1) { sell(pair, 1 / 3, 'first target +2R', B); pos.tp1Done = true; pos.stop = Math.max(pos.stop, pos.entry * 1.015); }
    if (pos.tp1Done) pos.stop = Math.max(pos.stop, pos.high - 2.5 * pos.a1, pos.entry * 1.015);   // only ever moves up
    if (B.pos[pair] && bid <= pos.stop) sell(pair, 1, pos.tp1Done ? 'trailing stop' : 'stop', B);
  }
}
async function readReal() {
  if (!process.env.KRAKEN_API_KEY || !process.env.KRAKEN_API_SECRET) { real = null; return; }
  try {
    const bal = await kraken('/0/private/Balance', {priv: true});
    const tb = await kraken('/0/private/TradeBalance', {priv: true, body: 'asset=ZUSD'}).catch(() => null);
    const was = real?.ok;
    real = {ok: true, at: now(), totalUsd: tb ? r2(+tb.eb) : null, balances: Object.fromEntries(Object.entries(bal).filter(([, v]) => +v > 0).map(([k, v]) => [k, +v]))};
    if (!was) say(`Kraken key OK (read only use): ${Object.keys(real.balances).length} assets with a balance${real.totalUsd != null ? ', total about $' + real.totalUsd : ''}`);
  } catch (e) {
    const err = /permission/i.test(e.message) ? 'Key works but lacks "Query Funds" permission' : e.message;
    if (real?.error !== err) say('Kraken key check failed: ' + err);
    real = {ok: false, at: now(), error: err};
  }
}


// ---------- STOCKS (paper) via Alpaca's free data (IEX feed). Kraken's API does not offer stocks to US accounts. ----------
// Off until ALPACA_KEY + ALPACA_SECRET are set. Uses ONLY market-data GET calls and the market clock: no order code.
const STK_SYMS = (process.env.STOCKS || 'SPY,QQQ,IWM,AAPL,MSFT,NVDA,AMZN,META,GOOGL,TSLA,AMD,AVGO,NFLX,PLTR,COIN').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
const STK_START = Number(process.env.STOCK_START_USD || 100);
const stk = {clock: null, clockAt: 0, reqHour: 0, errHour: 0, hourStart: now(), lastPrices: 0, err: ''};
const stkSig = {};
let achain = Promise.resolve();
function alpaca(url) {
  const run = async () => {
    await new Promise(r => setTimeout(r, 400));                       // ~150/min max, under Alpaca's free 200/min
    if (now() - stk.hourStart > 3600e3) { stk.hourStart = now(); stk.reqHour = 0; stk.errHour = 0; }
    stk.reqHour++;
    const res = await fetch(url, {signal: AbortSignal.timeout(15000), headers: {'APCA-API-KEY-ID': (process.env.ALPACA_KEY || '').trim(), 'APCA-API-SECRET-KEY': (process.env.ALPACA_SECRET || '').trim()}});
    if (!res.ok) throw new Error(`Alpaca ${res.status}${res.status === 401 || res.status === 403 ? ' (key refused)' : ''}`);
    return res.json();
  };
  const p = achain.then(run, run); achain = p.catch(() => { stk.errHour++; }); return p;
}

// Alpaca 24/5 sessions (US Eastern): overnight 8 PM-4 AM (Sun night to Fri 4 AM), pre 4-9:30 AM, regular 9:30-4, after 4-8 PM.
// Outside regular hours Alpaca takes LIMIT orders only, so the paper fills here act like limit orders at the quote.
function stkSession() {
  if (process.env.STK_SESSION_TEST) return process.env.STK_SESSION_TEST;
  const et = new Date(new Date().toLocaleString('en-US', {timeZone: 'America/New_York'}));
  const d = et.getDay(), m = et.getHours() * 60 + et.getMinutes();
  if (m >= 1200) return d >= 0 && d <= 4 ? 'overnight' : 'closed';        // Sun-Thu evenings
  if (m < 240) return d >= 1 && d <= 5 ? 'overnight' : 'closed';          // Mon-Fri early mornings
  if (d === 0 || d === 6) return 'closed';
  const holiday = stk.clock && !stk.clock.is_open && m >= 570 && m < 960; // weekday but the regular session is shut
  if (holiday) return 'closed';
  return m < 570 ? 'pre' : m < 960 ? 'regular' : 'after';
}
const SESSION_NAME = {regular: 'regular hours', pre: 'pre-market', after: 'after-hours', overnight: 'overnight', closed: 'market closed'};

function overnightSignal(c, t) {
  if (!t) return {ok: false, why: 'no clean live quote'};
  if (!c.h1 || c.h1.length < 60) return {ok: false, why: 'not enough 1h chart'};
  const q = c.q || []; const B = {};
  for (const x of q) { const k = Math.floor(x.t / 900e3); const b = B[k] ||= {t: k * 900e3, o: x.p, h: x.p, l: x.p, c: x.p, n: 0}; b.h = Math.max(b.h, x.p); b.l = Math.min(b.l, x.p); b.c = x.p; b.n++; }
  const cur = Math.floor(now() / 900e3);
  const done = Object.keys(B).map(Number).filter(k => k < cur && B[k].n >= 5).sort((a, b) => a - b).map(k => B[k]);
  if (done.length < 9) return {ok: false, why: `building live 15-min candles (${done.length}/9)`};
  const closes = c.h1.slice(0, -1).map(x => x.c), e20 = ema(closes.slice(-80), 20), e50 = ema(closes.slice(-120), 50), a1 = atr(c.h1.slice(0, -1));
  const last = done[done.length - 1], prev = done.slice(-9, -1);
  const hi = Math.max(...prev.map(x => x.h)), lo = Math.min(...prev.map(x => x.l));
  const spread = (t.ask - t.bid) / t.bid;
  const trend = last.c > e50 && e20 > e50, brk = last.c > hi, tight = spread < 0.005, stretched = last.c > e20 + 3 * a1;
  const why = !trend ? '1h trend not up' : !brk ? 'no 2-hour breakout' : !tight ? 'spread too wide' : stretched ? 'too stretched' : '';
  return {ok: !why, why: why || 'BUY', lo, a1, candleT: last.t};
}

// ---------- STOCK FOMO (paper only, owner Dec 7): buys stocks that are RUNNING today, like the Solana FOMO test ----------
// Source: Alpaca's free movers list (top gainers, real-time SIP %, resets at the 8:30 AM CT open), regular + after-hours.
// Buy when: up 5%+ today, price $2+, still rising (last 5 min up 0.5%+ on the IEX 1-min chart) with volume picking up.
// Scale in: $3 first, +$7 if the trade is up at 10 min with confidence 60+. NO time exit (owner): sells when confidence
// stays under 40 for 2 checks in a row. The old 10-min rule is only recorded as a shadow (field shadow10) for comparison.
// Buy also needs confidence 60+.
// Stop: today's % gain / 3, kept between -4% and -18% (stocks swing less than memecoins).
// Profit: once +10%, keep at least half of the best gain. Never re-buy a stock that lost today (CT).

// Stock FOMO confidence (0-100), owner Dec 7: hold while it stays strong, sell when it drops under 40 twice in a row.
//   momentum 30: last 5 min change (+0.5% or more = full, -1% or worse = 0)
//   trend 30: price vs its 30-min average (+1% above = full, 1% below = 0)
//   volume 25: last 5 min vs the 10 before (1.2x or more = full, 0.6x or less = 0)
//   spread 15: 0.2% or tighter = full, 1% or wider = 0
const lin = (x, lo, hi) => Math.max(0, Math.min(1, (x - lo) / (hi - lo)));
function fomoConf(bars, t) {
  if (!bars || bars.length < 12 || !t) return null;
  const last = bars[bars.length - 1], up5 = last.c / bars[bars.length - 6].c - 1;
  const avg30 = bars.slice(-30).reduce((a, b) => a + b.c, 0) / Math.min(30, bars.length), dev = last.c / avg30 - 1;
  const v5 = bars.slice(-5).reduce((a, b) => a + b.v, 0) / 5, v10 = bars.slice(-15, -5).reduce((a, b) => a + b.v, 0) / 10 || 1, rv = bars.rvSip != null ? bars.rvSip : v5 / v10;
  const spr = (t.ask - t.bid) / t.bid;
  const score = 30 * lin(up5, -0.01, 0.005) + 30 * lin(dev, -0.01, 0.01) + 25 * lin(rv, 0.6, 1.2) + 15 * (1 - lin(spr, 0.002, 0.01));
  return {score: Math.round(score), up5, rv, parts: {mom: Math.round(30 * lin(up5, -0.01, 0.005)), trend: Math.round(30 * lin(dev, -0.01, 0.01)), vol: Math.round(25 * lin(rv, 0.6, 1.2)), spread: Math.round(15 * (1 - lin(spr, 0.002, 0.01)))}};
}
const fomoCache = {};
async function fomoBars(sym) { const c = fomoCache[sym]; if (c && now() - c.t < 50e3) return c.b; const j = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=1Min&feed=iex&limit=60&sort=desc&start=${new Date(now() - 3 * 3600e3).toISOString()}`); const b = (j.bars || []).reverse(); fomoCache[sym] = {t: now(), b}; return b; }
// Overnight (owner Dec 9 11 PM CT "I thought we could trade 23/7"): stocks trade 24/5 (Sun 7 PM CT - Fri 7 PM CT). Overnight
// bars are 15 min late on the free plan, so the FOMO bot builds its own 1-min bars from the live overnight quote midpoints
// (no volume overnight: the volume part of confidence counts as neutral, and buys need a spread under 1%).
// Confidence history (owner Dec 10): every minute per checked stock: score, price and the parts behind it; 3 days.
// Held stocks + up to 10 candidates a minute. Saved gzipped under its own key only while the shared store is under 70% full.
const CH_KEY = 'kraken:confhist:v1'; let confHist = {}, chSavedAt = 0;
function confNote(sym, conf, price, c, held) { if (conf == null) return; const min = Math.floor(now() / 60e3); const a = (confHist[sym] ||= []);
  if (a.length && a[a.length - 1][0] === min) return; if (!held && Object.values(confHist).filter(x => x.length && x[x.length - 1][0] === min).length >= 12) return;
  const P = c?.parts || {}; a.push([min, conf, +(+price).toPrecision(6), P.mom ?? null, P.trend ?? null, P.vol ?? null, P.spread ?? null, mkt.score, held ? 1 : 0]); }
async function confHistSave() { const cut = Math.floor(now() / 60e3) - 3 * 1440; for (const k of Object.keys(confHist)) { confHist[k] = confHist[k].filter(r => r[0] >= cut); if (!confHist[k].length) delete confHist[k]; }
  if (now() - chSavedAt < 15 * 60e3 || !process.env.KV_URL) return; chSavedAt = now();
  try { const info = await kvCmd(['INFO', 'memory']); const used = Number((/used_memory:(\d+)/.exec(info) || [])[1] || 0), max = Number((/maxmemory:(\d+)/.exec(info) || [])[1] || 0);
    if (max && used > 0.70 * max) return; const z = zlib.gzipSync(JSON.stringify(confHist)).toString('base64'); if (z.length < 1.5e6) await kvCmd(['SET', CH_KEY, z]); } catch (e) {} }
async function confHistLoad() { try { const z = await kvCmd(['GET', CH_KEY]); if (z) confHist = JSON.parse(zlib.gunzipSync(Buffer.from(String(z), 'base64'))); } catch (e) {} }
const qMem = {};
// Trade-plan SHADOW (owner Dec 11 9:55 AM CT, spoken): every buy gets a plan from its own candles: play type (quick = 1-min
// candles: outside regular hours or stock up 50%+ today; swing = 5-min), support = last higher low, target = next swing high.
// Holding: new higher lows (3 candles each side) raise support (never lowers); a candle CLOSE above the target makes it
// support and the next high the target; a candle CLOSE 0.5%+ below support = plan exit. SHADOW ONLY: logs 'PLAN SHADOW', /state stocks.planLog; no orders.
function aggBars(b, n) { const out = []; for (const x of b) { const k = Math.floor(x.m / (n * 60e3)); const l = out[out.length - 1];
  if (l && l.k === k) { l.h = Math.max(l.h, x.h); l.l = Math.min(l.l, x.l); l.c = x.c; l.m2 = x.m; } else out.push({k, m: x.m, m2: x.m, o: x.o, h: x.h, l: x.l, c: x.c}); } return out; }
function pivots(b, k = 3) { const hi = [], lo = []; for (let i = k; i < b.length - k; i++) { const w = b.slice(i - k, i + k + 1);
  if (b[i].h >= Math.max(...w.map(x => x.h))) hi.push(b[i].h); if (b[i].l <= Math.min(...w.map(x => x.l))) lo.push(b[i].l); } return {hi, lo}; }
function planBars(sym, type) { const q = (qMem[sym] || []).slice(0, -1); return type === 'quick' ? q : aggBars(q, 5).slice(0, -1); }   // closed candles only
function planNote(P, sym, msg) { console.log(`PLAN SHADOW ${sym} (${P.type}): ${msg}`); S.planLog ||= []; S.planLog.unshift({sym, t: now(), type: P.type, msg}); S.planLog.length = Math.min(S.planLog.length, 80); }
function planShadow(sym, p, sess) {
  if (p.planS?.done) return;
  if (!p.planS) {
    const type = sess !== 'regular' || (+p.dayGain || 0) >= 50 ? 'quick' : 'swing', b = planBars(sym, type); if (b.length < (type === 'quick' ? 10 : 6)) return;
    const px = p.entry, pv = pivots(b), lows = pv.lo.filter(x => x < px), highs = pv.hi.filter(x => x > px * 1.002);
    const sup = lows.length ? lows[lows.length - 1] : Math.min(...b.slice(-6).map(x => x.l)), tgt = highs.length ? Math.min(...highs) : null;
    p.planS = {type, sup: +sup.toPrecision(5), tgt: tgt ? +tgt.toPrecision(5) : null, at: now(), entry: px};
    planNote(p.planS, sym, `bought ${px.toPrecision(5)}; support ${p.planS.sup} (${((p.planS.sup / px - 1) * 100).toFixed(1)}%), ${tgt ? 'target ' + p.planS.tgt + ' (+' + ((tgt / px - 1) * 100).toFixed(1) + '%)' : 'no resistance above (new highs)'}`); return;
  }
  const P = p.planS, b = planBars(sym, P.type); if (b.length < 4) return; const c = b[b.length - 1].c, pv = pivots(b);
  const hl = pv.lo.filter(x => x < c && x > P.sup); if (hl.length) { const n = +hl[hl.length - 1].toPrecision(5); if (n > P.sup) { planNote(P, sym, `higher low: support up ${P.sup} -> ${n}`); P.sup = n; } }
  if (P.tgt && c > P.tgt) { const nx = pv.hi.filter(x => x > c * 1.002); const old = P.tgt; P.sup = Math.max(P.sup, old); P.tgt = nx.length ? +Math.min(...nx).toPrecision(5) : null; planNote(P, sym, `closed above target ${old}: it is now support; next target ${P.tgt ?? 'none (new highs)'}`); }
  if (c < P.sup * 0.995) { P.done = true; P.exit = c; P.exitAt = now(); planNote(P, sym, `PLAN EXIT: candle closed ${c.toPrecision(5)} under support ${P.sup} (${((c / P.entry - 1) * 100).toFixed(1)}% from entry)`); }
}
// Plan package room check (owner Dec 11 "Yes"): the next resistance = lowest swing high above the buy price (pivots, 3 candles
// each side, plus the highest high of the last 3 closed candles). Under 4% away = no buy. None above (new highs) = target +10%.
function roomCheck(bars, type, px) {
  const b0 = (bars || []).map(x => ({...x, m: x.m ?? Date.parse(x.t)})).filter(x => x.m > 0).slice(0, -1), b = type === 'quick' ? b0 : aggBars(b0, 5).slice(0, -1);
  if (b.length < 7) return {tgt: +(px * 1.10).toPrecision(5), note: 'few candles: default target +10%'};
  const cand = [...pivots(b).hi, Math.max(...b.slice(-3).map(x => x.h))].filter(x => x > px * 1.002);
  if (!cand.length) return {tgt: +(px * 1.10).toPrecision(5), note: 'no resistance above (new highs): default target +10%'};
  const tgt = Math.min(...cand), room = tgt / px - 1;
  if (room < 0.04) return {why: `only ${(room * 100).toFixed(1)}% room to the next high ${tgt.toPrecision(5)} (needs 4%)`};
  return {tgt: +tgt.toPrecision(5), note: `next high ${tgt.toPrecision(5)} (+${(room * 100).toFixed(1)}%)`};
}
function noteQuote(sym, t) { const m = (qMem[sym] ||= []), mid = (t.bid + t.ask) / 2, min = Math.floor(now() / 60e3) * 60e3, last = m[m.length - 1];
  if (last && last.m === min) { last.h = Math.max(last.h, mid); last.l = Math.min(last.l, mid); last.c = mid; } else m.push({m: min, t: new Date(min).toISOString(), o: mid, h: mid, l: mid, c: mid, v: 1});
  while (m.length && now() - m[0].m > 3 * 3600e3) m.shift(); }
// Owner Dec 9 11:43 PM CT: "At night we should only be searching for stocks we can trade at night". Alpaca marks those with the
// asset attribute overnight_tradable (and overnight_halted when halted). Checked once per stock per 12 h.
const ontCache = {};
// Whole-market scan (owner Dec 11 7:01 AM CT "I don't think we're scanning enough stocks"): every 5 min, snapshots of
// EVERY active US stock on NASDAQ/NYSE/AMEX/ARCA/BATS (~5-6k symbols, 500 per call = ~12 calls, free plan) instead of
// only the movers list + top-100 most-traded. Keeps the 60 biggest gainers (up 5%+, live quote under 10 min old, spread
// inside the session limit) for the FOMO scan. At night only overnight-tradable stocks. STK_UNIVERSE=off reverts.
const UNI_ON = process.env.STK_UNIVERSE !== 'off';
const uni = {syms: [], ont: new Set(), at: 0, sweepAt: 0, hits: [], scanned: 0, quoted: 0, up5: 0, err: '', busy: false};
async function uniSweep() {
  if (!UNI_ON || uni.busy || now() - uni.sweepAt < 5 * 60e3) return; const sess = stkSession(); if (sess === 'closed') return;
  uni.busy = true; uni.sweepAt = now();
  try {
    if (!uni.syms.length || now() - uni.at > 6 * 3600e3) {
      const a = await alpaca('https://api.alpaca.markets/v2/assets?status=active&asset_class=us_equity'), ex = new Set(['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'BATS']);
      uni.syms = a.filter(x => x.tradable && ex.has(x.exchange) && /^[A-Z]{1,5}$/.test(x.symbol)).map(x => x.symbol);
      uni.ont = new Set(a.filter(x => (x.attributes || []).includes('overnight_tradable') && !(x.attributes || []).includes('overnight_halted')).map(x => x.symbol)); uni.at = now();
    }
    const night = sess === 'overnight', list = night ? uni.syms.filter(x => uni.ont.has(x)) : uni.syms, lim = sess === 'regular' ? 0.03 : Math.max(0.03, STK_EXT_SPREAD), minP = Number(process.env.STK_MIN_PRICE ?? 0.10);
    const hits = []; let quoted = 0, up5 = 0;
    for (let i = 0; i < list.length; i += 500) {
      let sn; try { sn = await alpaca(`https://data.alpaca.markets/v2/stocks/snapshots?feed=${night ? 'overnight' : 'iex'}&symbols=` + list.slice(i, i + 500).join(',')); } catch (e) { uni.err = e.message; continue; }
      for (const [sym, x] of Object.entries(sn || {})) {
        const q = x?.latestQuote, pc = x?.prevDailyBar?.c, dc = x?.dailyBar?.c; if (!q || !(+q.bp > 0) || !(+q.ap >= +q.bp)) continue;
        if (q.t && now() - Date.parse(q.t) > 10 * 60e3) continue; quoted++;
        const mid = (+q.bp + +q.ap) / 2, ref = sess === 'pre' || night ? (dc || pc) : pc; if (!(ref > 0) || mid < minP) continue;
        const ch = (mid / (sess === 'after' ? pc : ref) - 1) * 100; if (ch < 5) continue;
        // Snapshot closes are not split-adjusted (reverse splits showed ACOR +2809%, FPSX +1663% on Dec 11) and thin IEX closes
        // are odd-lot prints: skip over +400% and stocks with under 1,000 IEX shares yesterday.
        if (ch > 400 || +(x?.prevDailyBar?.v || 0) < 1000) continue; up5++;
        if ((+q.ap - +q.bp) / +q.bp >= lim) continue;
        hits.push({symbol: sym, percent_change: ch, price: mid, extra: true, uni: true});
      }
    }
    uni.hits = hits.sort((a, b) => b.percent_change - a.percent_change).slice(0, 60); uni.scanned = list.length; uni.quoted = quoted; uni.up5 = up5; uni.err = '';
    console.log(`Whole-market scan (${sess}): ${list.length} stocks checked, ${quoted} with a fresh free quote, ${up5} up 5%+, ${hits.length} also with a tradable spread: ${uni.hits.slice(0, 12).map(g => g.symbol + ' +' + Math.round(g.percent_change) + '%').join(', ')}`);
  } catch (e) { uni.err = e.message; console.log('whole-market scan failed: ' + e.message); }
  uni.busy = false;
}
async function overnightOk(sym) { if (uni.ont.size && now() - uni.at < 12 * 3600e3) return uni.ont.has(sym);
  const c = ontCache[sym]; if (c && now() - c.t < 12 * 3600e3) return c.ok;
  try { let a; try { a = await alpaca('https://api.alpaca.markets/v2/assets/' + sym); } catch (e) { a = await alpaca('https://paper-api.alpaca.markets/v2/assets/' + sym); } const at = a.attributes || [];
    const ok = a.tradable !== false && at.includes('overnight_tradable') && !at.includes('overnight_halted'); ontCache[sym] = {t: now(), ok};
    if ((fomoSt.ontLogged = (fomoSt.ontLogged || 0) + 1) <= 3) console.log(`overnight check ${sym}: ${ok ? 'tradable' : 'not tradable'} (attributes: ${at.join(',') || 'none'})`); return ok; }
  catch (e) { if (!fomoSt.ontErr) console.log('overnight check failed: ' + e.message); fomoSt.ontErr = e.message; return null; } }
const quoteBars = sym => (qMem[sym] || []).slice(-60);
// Owner Dec 10 4:17 PM CT "Yes fix it" (fix the stock data): the free IEX feed has only 0.3-3% of trades, so its relative volume
// was often badly wrong and thin stocks showed stale prices. During regular + after hours:
//   prices/momentum/trend = the bot's own 1-min bars from live quote midpoints (once 12+ min are collected, else IEX trade bars)
//   relative volume = whole-market (SIP) 1-min bars, free when 16+ min old (last 5 vs previous 10 complete minutes)
//   skip a buy when the last IEX trade and the live quote disagree by 3%+ (stale price)
// STK_DATA_FIX=off restores the old IEX-only data.
const STK_DATA_FIX = process.env.STK_DATA_FIX !== 'off';
// Owner Dec 10 9:20 PM CT: after-hours/pre/overnight spread limit 4% (was 1% pre/overnight, 3% after hours) "so it can buy". Regular stays 3%.
const STK_EXT_SPREAD = Number(process.env.STK_EXT_SPREAD ?? 0.04);
const sipCache = {};
async function sipRv(sym) { const c = sipCache[sym]; if (c && now() - c.t < 60e3) return c.rv;
  let rv = null; try { const j = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=1Min&feed=sip&limit=30&sort=desc&start=${new Date(now() - 4 * 3600e3).toISOString()}&end=${new Date(now() - 16 * 60e3).toISOString()}`);
    const b = (j.bars || []).reverse(); if (b.length >= 15) { const v5 = b.slice(-5).reduce((a, x) => a + x.v, 0) / 5, v10 = b.slice(-15, -5).reduce((a, x) => a + x.v, 0) / 10; if (v10 > 0) rv = v5 / v10; } } catch (e) {}
  sipCache[sym] = {t: now(), rv}; return rv; }
async function dayBars(sym) {
  const iex = await fomoBars(sym), q = quoteBars(sym), b = q.length >= 12 ? q.slice() : iex.slice();
  b.rvSip = await sipRv(sym); b.lastTrade = iex[iex.length - 1]?.c ?? null; b.lastTradeAt = iex[iex.length - 1]?.t ?? null; b.src = q.length >= 12 ? 'quotes' : 'iex';
  return b; }
const FO = () => (S.fomo ||= {startUsd: 100, cash: 100, pos: {}, closed: [], lostToday: {}, day: '', startedAt: now()});
// All-in test (owner Dec 7): one trade at a time with the WHOLE paper balance, winnings reinvested, same buy/sell rules,
// no scale-in. Separate paper account so it can be compared with the normal version.
const FA = () => S.realOnlyV ? null : (S.fomoAll ||= {startUsd: 100, cash: 100, pos: {}, closed: [], lostToday: {}, day: '', startedAt: now()});
// Owner Dec 9 8:20 PM CT: the stock FOMO books (normal + all-in) switch to the Dec 9 memecoin rules. The Dec 8 version keeps
// running beside them in a comparison book (S.fomoOld) that starts as an exact copy of the normal book at switch time.
const FOLD = () => S.realOnlyV ? null : S.fomoOld;
// Owner Dec 9 10:58 PM CT: "I only want the top one running ... get rid of the other 2". Only the normal stock FOMO book
// (Dec 9 rules) buys. The 15-stock breakout book, the all-in test and the Dec 8 comparison copy stop buying (open trades,
// if any, still get managed until they close; history kept). Env STK_BREAKOUT=on / STK_ALLIN=on / STK_OLDCMP=on restore.
const BRK_ON = process.env.STK_BREAKOUT === 'on';
const offBooks = () => { if (S.fomoAll) S.fomoAll.off = process.env.STK_ALLIN !== 'on'; if (S.fomoOld) S.fomoOld.off = process.env.STK_OLDCMP !== 'on'; };
function switchToV9() {
  if (S.rulesV9 || !S.fomo) return;
  const eqOf = F => { let e = F.cash; for (const p of Object.values(F.pos)) e += (p.qty + (p.lots || []).reduce((a, l) => a + l.qty, 0)) * (p.lastBid || p.entry || p.avg); return r2(e); };
  S.fomoOld = {...structuredClone(S.fomo), closed: [], startUsd: eqOf(S.fomo), startedAt: now(), copyOf: 'normal book'};
  for (const F of [S.fomo, S.fomoAll]) if (F) F.v9From = {at: now(), equity: eqOf(F), trades: F.closed.length};
  S.stkMem ||= {}; S.rulesV9 = now();
  say(`Stock FOMO: normal + all-in books now use the Dec 9 memecoin rules; the Dec 8 rules keep running in a copy of the normal book ($${S.fomoOld.startUsd})`);
}

// Market 0-100 for the stock FOMO confidence (main-bot style: 70% day + 30% hour breadth) over the 15 watched stocks.
const mkt = {score: 0, at: 0};
// Owner Dec 10 3:15 PM CT: "Leave the market data off for the stock option": stock confidence = the stock's own score only (was 80% stock + 20% market). STK_MKT_W=0.2 restores.
const MKT_W = Number(process.env.STK_MKT_W ?? 0);
// Owner Dec 10 3:17 PM CT "Yes" (stocks buy at the signal): no planned dip wait; buy right away at confidence 70+, limit at the ask + slippage. STK_PLAN=on restores the wait.
const STK_PLAN = process.env.STK_PLAN === 'on';
function updateMarket() {
  const todayET = new Date().toLocaleDateString('en-US', {timeZone: 'America/New_York'});
  const rows = STK_SYMS.map(sym => { const k = 'STK:' + sym, t = ticks[k], h1 = candles[k]?.h1 || []; if (!t) return {};
    const prev = [...h1].reverse().find(b => new Date(b.t).toLocaleDateString('en-US', {timeZone: 'America/New_York'}) !== todayET);
    const ago = h1.length >= 2 ? h1[h1.length - 2].c : null;
    return {px: t.last, prevClose: prev?.c, hourAgo: ago}; });
  mkt.score = marketScore(rows); mkt.at = now();
}
const fomoSt = {lastScan: 0, movers: [], err: '', seen: []};
// Last hour from 1-min bars: % change, $ traded, low. Null change if the bars don't reach back an hour.
function hourStats(bars) {
  const cut = now() - 3600e3, inH = bars.filter(b => Date.parse(b.t) > cut), ref = [...bars].reverse().find(b => Date.parse(b.t) <= cut);
  const last = bars[bars.length - 1];
  return {ch: ref && last ? last.c / ref.c - 1 : null, usd: inH.reduce((a, b) => a + b.c * b.v, 0), low: inH.length ? Math.min(...inH.map(b => b.l)) : null};
}
// Entry checks for one mover. v9 adds: up-hour-and-day market bypass, 6 h no-rebuy, loss bar, per-stock lessons (shared memory).
function fomoCheck(F, v9, g, t, bars, night = false) {
  const sym = g.symbol, c = fomoConf(bars, t);
  if (!c) return {why: night ? `building price history from live quotes (${(qMem[sym] || []).length} of 12 min)` : 'too few trades on IEX'};
  const h = hourStats(bars), updh = v9 && h.ch != null && h.ch >= 0.01 && g.percent_change >= 1 && h.usd >= 5000;
  const conf = Math.round((1 - MKT_W) * c.score + MKT_W * (updh ? 100 : mkt.score));
  const spr = (t.ask - t.bid) / t.bid, reg = stkSession() === 'regular', lim = reg ? 0.03 : STK_EXT_SPREAD, wide = spr > lim ? `spread ${(spr * 100).toFixed(1)}% too wide (${reg ? '' : 'outside regular hours '}needs under ${(lim * 100).toFixed(0)}%)` : '';
  const mid = (t.ask + t.bid) / 2, lt = bars.lastTrade, stale = lt && mid > 0 && Math.abs(lt / mid - 1) >= 0.03 && bars.lastTradeAt && now() - Date.parse(bars.lastTradeAt) < 3 * 60e3 ? `price data disagree (last trade ${lt} vs quote ${mid.toPrecision(4)})` : '';
  const base = wide ? wide : stale ? stale : c.up5 < 0.005 ? `not rising now (${(c.up5 * 100).toFixed(1)}% in 5 min)` : c.rv < 1 ? 'volume fading' : '';
  if (!v9) {
    const lossAt = F.lossAt?.[sym], need = R.buyConf + (lossAt && new Date(lossAt).toDateString() === new Date().toDateString() ? R.lossConfAdd : 0);
    return {conf, c, h, why: base || (conf < need ? `confidence ${conf} (needs ${need})` : '')};
  }
  const m = S.stkMem[sym] || {};
  let need = R10.buyConf, why = base;
  if (!why && m.lossConf != null && m.lossConf + 1 > need) need = m.lossConf + 1;
  if (!why && conf < need) why = `confidence ${conf} (needs ${need}${need > R10.buyConf ? ', above the losing buy' : ''})`;
  for (const l of m.lessons || []) if (!why) {
    if (MKT_W > 0 && l.mktLow && !updh && mkt.score < 40) why = 'lesson: lost on it before with the market under 40';
    else if (l.hourNotUp && !(h.ch > 0)) why = 'lesson: lost on it before when it was not up over the hour';
  }
  return {conf, c, h, updh, why};
}
async function fomoCycle(sess, F = FO(), allIn = false, v9 = true) {
  if (!F) return;
  const day = new Date().toLocaleDateString('en-US', {timeZone: 'America/Chicago'});
  if (F.day !== day) { F.day = day; F.lostToday = {}; }
  const open = sess === 'regular' || sess === 'after' || sess === 'pre' || sess === 'overnight', night = sess === 'overnight', main = F === S.fomo;
  // Pre-market too: free IEX bars are too thin before the open, so use the bot's own 1-min bars from live quotes.
  const qb = night || sess === 'pre', getBars = qb ? async sym => quoteBars(sym) : STK_DATA_FIX ? dayBars : fomoBars;
  F.plan ||= {};
  if (!open || F.off) for (const sym of Object.keys(F.plan)) { delete F.plan[sym]; say(`FOMO${allIn ? ' ALL-IN' : ''} planned entry ${sym} dropped (session ended)`); }
  const held = Object.keys(F.pos);
  if ((!open || F.off) && !held.length) return;
  const tag = `FOMO${allIn ? ' ALL-IN' : ''}${v9 ? '' : ' OLD-RULES'}`;
  try {
    if (open && main && now() - fomoSt.lastScan > 120e3) { const m = await alpaca(`https://data.alpaca.markets/v1beta1/screener/stocks/movers?top=50`); let mv = (m.gainers || []).filter(g => g.percent_change >= 5 && g.price >= Number(process.env.STK_MIN_PRICE ?? 0.10) &&   /* owner Dec 10 1:22 PM CT: penny stocks OK (was $2) */ /^[A-Z]{1,5}$/.test(g.symbol));
      // Owner Dec 10 6:38 PM CT "Stocks that are eligible to be traded now": after hours most top gainers have no free quote, so
      // also pull the 100 most-traded stocks, keep those up 5%+ that have a live quote now, and add them to the pool.
      if (UNI_ON && uni.hits.length && now() - uni.sweepAt < 15 * 60e3) { const have = new Set(mv.map(g => g.symbol)); for (const g of uni.hits) if (!have.has(g.symbol)) mv.push(g); fomoSt.extra = mv.filter(g => g.extra).length; mv.sort((a, b) => b.percent_change - a.percent_change); }
      else if (sess !== 'regular') { try { const ma = await alpaca('https://data.alpaca.markets/v1beta1/screener/stocks/most-actives?by=trades&top=100'); const have = new Set(mv.map(g => g.symbol));
        const extra = (ma.most_actives || []).map(x => x.symbol).filter(x => /^[A-Z]{1,5}$/.test(x) && !have.has(x)).slice(0, 100);
        if (extra.length) { const sn = await alpaca(`https://data.alpaca.markets/v2/stocks/snapshots?feed=${night ? 'overnight' : 'iex'}&symbols=` + extra.join(','));
          for (const [sym, x] of Object.entries(sn || {})) { const q = x?.latestQuote, pc = x?.prevDailyBar?.c, dc = x?.dailyBar?.c; if (!q || !(+q.bp > 0) || !(+q.ap >= +q.bp)) continue; const mid = (+q.bp + +q.ap) / 2, ref = sess === 'pre' || night ? (dc || pc) : pc; if (!(ref > 0)) continue;
            const ch = (mid / (sess === 'after' ? pc : ref) - 1) * 100; if (ch >= 5 && mid >= Number(process.env.STK_MIN_PRICE ?? 0.10)) mv.push({symbol: sym, percent_change: ch, price: mid, extra: true}); } } fomoSt.extra = mv.filter(g => g.extra).length; } catch (e) { fomoSt.extraErr = e.message; } }
      if (night) { const ok = []; for (const g of mv) if (await overnightOk(g.symbol)) ok.push(g); fomoSt.nightSkipped = mv.length - ok.length; if (!ok.length) console.log(`FOMO scan (overnight): none of ${mv.length} movers can trade overnight right now`); mv = ok; } else fomoSt.nightSkipped = 0;
      fomoSt.movers = mv; fomoSt.lastScan = now(); fomoSt.err = ''; }
    const syms = [...new Set([...held, ...Object.keys(F.plan), ...(open ? fomoSt.movers.map(g => g.symbol) : [])])]; if (!syms.length) return;
    const feed = sess === 'overnight' ? 'overnight' : 'iex';
    const q = await alpaca(`https://data.alpaca.markets/v2/stocks/quotes/latest?feed=${feed}&symbols=` + syms.join(','));
    const qt = {}, qAll = {}; for (const [k, x] of Object.entries(q.quotes || {})) if (+x.bp > 0 && +x.ap >= +x.bp && (+x.ap - +x.bp) / +x.bp < 0.10) { qAll[k] = {bid: +x.bp, ask: +x.ap}; if ((+x.ap - +x.bp) / +x.bp < (sess === 'regular' ? 0.03 : Math.max(0.03, STK_EXT_SPREAD))) qt[k] = qAll[k]; }
    if (main) for (const [k, t] of Object.entries(qAll)) noteQuote(k, t);
    const copy = (fn, arg) => { if (main && live && live[fn]) live[fn]({...arg, sess}).catch(e => say('LIVE error: ' + e.message)); };   // real account copies the paper bot (OFF unless STOCK_LIVE=on)
    const sellBook = (sym, p, bid, qty, cost, why, age) => { const got = qty * bid, pnl = got - cost; F.cash += got; F.closed.unshift({base: sym, at: now(), heldMin: Math.round(age), entry: p.entry, exit: bid, usdIn: r2(cost), pnl: r2(pnl), pct: r2(pnl / cost * 100), why}); F.closed.length = Math.min(F.closed.length, 200); say(`${tag} STOCK SELL ${sym} ${pnl >= 0 ? '+' : ''}$${r2(pnl)} (${why})`); afterAdd(sym, bid, why, pnl); if (p.planS && main) planNote(p.planS, sym, p.planS.done ? `real sold ${bid.toPrecision(5)} (${why}); plan had exited at ${p.planS.exit.toPrecision(5)}` : `real sold ${bid.toPrecision(5)} (${why}) while plan still held; plan support was ${p.planS.sup}${p.planS.tgt ? ', target ' + p.planS.tgt : ''}`); return pnl; };
    for (const sym of held) {
      const p = F.pos[sym], t = qt[sym] || qAll[sym]; if (!t) continue;   // held trades are managed even with a wide spread
      if (p.entry == null) { p.entry = p.avg; p.stopPct = Math.min(R.stopCap, p.stopPct || 10); p.lots = []; }   // trades opened under the old rules
      const bid = t.bid * (1 - SLIP); p.lastBid = bid; const age = (now() - p.at) / 60e3;
      let c = null; if (open) { try { c = fomoConf(await getBars(sym), t); } catch (e) {} }
      if (c) { p.conf = Math.round((1 - MKT_W) * c.score + MKT_W * mkt.score); p.low = p.conf < (v9 && (p.conf0 ?? 0) >= 80 ? R10.hiExitConf : v9 && (p.conf0 ?? 0) >= 70 ? 60 : 40) ? (p.low || 0) + 1 : 0; p.lowSince = p.low ? (p.lowSince || Date.now()) : null; confNote(sym, p.conf, bid, c, true); }
      if (main) try { planShadow(sym, p, sess); } catch (e) {}
      const d = (v9 ? decide9 : decide)(p, bid, now(), allIn ? 0 : F.cash);
      // Owner-requested sale: Render env STK_SELL_NOW="SYM@2026-12-11T16:30:00Z,..." sells SYM if this trade was bought before that time.
      for (const it of (process.env.STK_SELL_NOW || '').split(',')) { const [s0, t0] = it.trim().split('@'); if (main && s0 && s0.toUpperCase() === sym && p.at < Date.parse(t0 || '2100-01-01')) { d.sell = 'owner asked to sell'; d.add = false; } }
      for (const i of d.lots.sort((a, b) => b - a)) { const l = p.lots[i]; copy('onSell', {sym, frac: l.qty / (p.qty + p.lots.reduce((a, x) => a + x.qty, 0)), why: 'step-add lot 20% trail', bid: t.bid}); sellBook(sym, p, bid, l.qty, l.cost, 'step-add lot 20% trail', age); p.lots.splice(i, 1); }
      if (d.sell) {
        copy('onSell', {sym, frac: 1, why: d.sell, bid: t.bid});
        let pnl = sellBook(sym, p, bid, p.qty, p.cost, d.sell, age);
        for (const l of p.lots || []) pnl += sellBook(sym, p, bid, l.qty, l.cost, d.sell + ' (add lot)', age);
        if (!v9) { if (pnl < 0) { F.lossAt ||= {}; F.lossAt[sym] = now(); } }
        else {   // shared per-stock memory (both Dec 9 books): 6 h no-rebuy, loss bar, lessons; 2 wins clear the lessons
          const m = (S.stkMem[sym] ||= {lessons: [], wins: 0});
          if (pnl < 0) { m.lossAt = now(); m.lossConf = p.conf0 ?? p.conf; m.wins = 0; m.lessons = [...(m.lessons || []), {at: now(), pnl: r2(pnl), mktLow: (p.bmkt ?? 0) < 40, hourNotUp: !(p.bhour > 0)}].slice(-3); }
          else if (pnl > 0) { m.wins = (m.wins || 0) + 1; m.lossConf = null; if (m.wins >= 2) { m.lessons = []; m.wins = 0; } }
        }
        delete F.pos[sym]; continue;
      }
      if (d.add) { let eqA = F.cash; for (const q of Object.values(F.pos)) eqA += (q.qty + (q.lots || []).reduce((a, l) => a + l.qty, 0)) * (q.lastBid || q.entry); copy('onBuy', {sym, share: R.stepUsd / eqA, ask: t.ask, why: 'step-add', add: true}); const px = t.ask * (1 + SLIP); p.lots.push({qty: R.stepUsd / px, cost: R.stepUsd, px, high: px}); p.adds = (p.adds || 0) + 1; F.cash -= R.stepUsd; say(`${tag} STOCK STEP-ADD ${sym} +$${R.stepUsd} at ${px} (+${(R.stepPct * 100 * p.adds).toFixed(0)}% over first buy)`); }
    }
    if (!open || F.off) return;
    let eqF = F.cash; for (const p of Object.values(F.pos)) eqF += (p.qty + (p.lots || []).reduce((a, l) => a + l.qty, 0)) * (p.lastBid || p.entry || p.avg);
    const h1Stop = async sym => { let h1 = []; try { const j = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=1Hour&feed=iex&limit=60&sort=desc&start=${new Date(now() - 10 * 86400e3).toISOString()}`); h1 = (j.bars || []).reverse().map(b => ({h: b.h, l: b.l})); } catch (e) {} return (v9 ? swingStopPct9 : swingStopPct)(h1); };
    const doBuy = async (sym, px, conf, dayGain, how, extra = {}) => {
      const cap = v9 && !allIn && now() < R10.maxOpenUntil, nPos = Object.keys(F.pos).length;
      if (cap && nPos >= R10.maxOpen) return false;
      const usd = cap ? F.cash / Math.max(1, R10.maxOpen - nPos) : v9 && !allIn ? Math.min(F.cash, eqF * (conf >= 80 ? Math.min(1, 0.2 + (conf - 80) / 20 * 0.8) : Math.max(0.10, 0.10 + (conf - 70) / 10 * 0.10))) : sizeUsd(F.cash, eqF, conf, allIn); if (usd < 3) return false;   // owner Dec 10 1:20 PM CT: 80 = 20% of the account, 100 = everything, straight line between, capped by cash
      const stopPct = v9 && conf >= R10.buyConf ? R10.hiStop : await h1Stop(sym);
      copy('onBuy', {sym, share: usd / eqF, ask: px / (1 + SLIP), why: how, tgt: extra.tgt});
      F.cash -= usd; F.pos[sym] = {base: sym, qty: usd / px, cost: usd, entry: px, avg: px, high: px, at: now(), stopPct, dayGain, conf, conf0: conf, low: 0, lots: [], adds: 0, bmkt: mkt.score, ...extra};
      say(`${tag} STOCK BUY ${sym} $${r2(usd)} at ${px} (${how}; up ${(+dayGain).toFixed(1)}% today, confidence ${conf}, market ${mkt.score}, stop -${stopPct}%${extra.tgt ? `; ${extra.ptype} play, half limit at ${extra.tgt} (${extra.tnote})` : ''})`);
      return true;
    };
    // Dec 9 planned entries: limit halfway between the signal and the 1-hour low, up to 60 min; then buy at the market only if
    // the rules still pass and the price is above the signal; otherwise skip.
    for (const [sym, P] of Object.entries(F.plan)) {
      const t = qt[sym], waited = (now() - P.at) / 60e3;
      if (F.pos[sym] || waited > R9.planMin + 15) { delete F.plan[sym]; continue; }
      if (!t) continue;
      if (t.ask <= P.L) { delete F.plan[sym];
        let ck = {conf: null}; try { ck = fomoCheck(F, true, fomoSt.movers.find(x => x.symbol === sym) || {symbol: sym, percent_change: P.dayGain}, t, await getBars(sym), qb); } catch (e) {}
        if (!(ck.conf >= R10.buyConf)) { say(`${tag} planned entry ${sym} reached but skipped: confidence now ${ck.conf ?? 'unknown'} (needs ${R10.buyConf} at the fill)`); continue; }
        P.conf = ck.conf; await doBuy(sym, Math.min(P.L, t.ask * (1 + SLIP)), P.conf, P.dayGain, `planned entry filled after ${Math.round(waited)} min`, {bhour: P.hourCh, sig: P.sig}); continue; }
      if (waited >= R9.planMin) {
        delete F.plan[sym];
        const g = fomoSt.movers.find(x => x.symbol === sym) || {symbol: sym, percent_change: P.dayGain};
        let ck = {why: 'no bars'}; try { ck = fomoCheck(F, true, g, t, await getBars(sym), qb); } catch (e) {}
        if (!ck.why && t.ask > P.sig) await doBuy(sym, t.ask * (1 + SLIP), ck.conf, g.percent_change, 'planned entry not reached in 60 min, still above the signal: market buy', {bhour: ck.h?.ch, sig: P.sig});
        else say(`${tag} planned entry ${sym} skipped (not reached in 60 min; ${ck.why || 'price ' + t.ask + ' not above the signal ' + P.sig})`);
      }
    }
    const seen = []; let nChecked = 0; if (main) fomoSt.noQuote = 0;
    for (const g of fomoSt.movers) {
      const sym = g.symbol;
      if (allIn && (Object.keys(F.pos).length || Object.keys(F.plan).length)) break;   // all-in test: one trade at a time
      if (F.pos[sym]) continue;
      if (v9 && !allIn && now() < R10.maxOpenUntil && Object.keys(F.pos).length + Object.keys(F.plan).length >= R10.maxOpen && !F.plan[sym]) { seen.push({base: sym, ch: g.percent_change, why: `${R10.maxOpen} trades already open or waiting (max ${R10.maxOpen} until midnight CT)`}); continue; }
      if (F.plan[sym]) { seen.push({base: sym, ch: g.percent_change, conf: F.plan[sym].conf, why: `waiting for the planned entry ${F.plan[sym].L} (${Math.round((now() - F.plan[sym].at) / 60e3)} of 60 min)`}); continue; }
      const lossAt = v9 ? S.stkMem[sym]?.lossAt : F.lossAt?.[sym], blockH = v9 ? R9.lossBlockH : R.lossBlockH, agoH = lossAt ? (now() - lossAt) / 3600e3 : 99;
      if (agoH < blockH) { seen.push({base: sym, ch: g.percent_change, why: `lost on it ${agoH.toFixed(1)} h ago (${blockH} h pause)`}); continue; }
      const t = qt[sym] || qAll[sym]; if (!t) { fomoSt.noQuote = (fomoSt.noQuote || 0) + 1; continue; }   // owner: only show stocks we can actually trade (free IEX feed has no quote for many small caps)
      if (++nChecked > 15) continue;   // keeps data calls under the free limit   // owner: at night only show stocks that trade at night
      if (F.cash < 3) { seen.push({base: sym, ch: g.percent_change, why: 'no paper cash'}); continue; }
      let bars = [];
      try { bars = await getBars(sym); } catch (e) { continue; }
      const ck = fomoCheck(F, v9, g, t, bars, qb); if (main) confNote(sym, ck.conf, t.ask, ck.c, false);
      seen.push({base: sym, ch: g.percent_change, conf: ck.conf, why: ck.why || (ck.updh ? 'BUY (up on the hour and the day: market skipped)' : 'BUY')});
      if (ck.why) continue;
      const sig = t.ask * (1 + SLIP), pk = {};
      if (v9 && main && PKG_ON()) { const ptype = sess !== 'regular' || (+g.percent_change || 0) >= 50 ? 'quick' : 'swing', rc = roomCheck(bars, ptype, sig);
        if (rc.why) { seen[seen.length - 1].why = rc.why; continue; } Object.assign(pk, {tgt: rc.tgt, tnote: rc.note, ptype}); }
      if (v9 && STK_PLAN) {
        const lo = ck.h.low, L = lo ? (sig + lo) / 2 : sig;
        if (L < sig * 0.997) { F.plan[sym] = {at: now(), sig, L: +L.toPrecision(6), lo1h: lo, conf: ck.conf, dayGain: g.percent_change, hourCh: ck.h.ch};
          say(`${tag} STOCK SIGNAL ${sym} at ${sig.toPrecision(6)}: limit set at ${F.plan[sym].L} (halfway to the 1-hour low ${lo}), waits up to 60 min`); continue; }
      }
      const ok = await doBuy(sym, sig, ck.conf, g.percent_change, v9 ? (STK_PLAN ? 'already at the planned entry' : 'buy at the signal') : 'market buy', {bhour: ck.h?.ch, ...pk});
      if (ok && allIn) break;
    }
    if (main) { fomoSt.seen = seen; if (!fomoSt.sumAt || now() - fomoSt.sumAt > 15 * 60e3) { fomoSt.sumAt = now(); console.log(`FOMO scan (${sess}, market ${mkt.score}, added from ${UNI_ON && uni.hits.length ? "whole-market scan" : "most-traded"}: ${fomoSt.extra || 0}, hidden: ${night ? fomoSt.nightSkipped + ' not tradable overnight, ' : ''}${fomoSt.noQuote || 0} with no quote on the free feed): ` + seen.slice(0, 12).map(x => `${x.base} +${(+x.ch).toFixed(0)}% conf ${x.conf ?? '-'}: ${x.why}`).join(' | ')); } }
  } catch (e) { if (fomoSt.err !== e.message) say('FOMO stocks: ' + e.message); fomoSt.err = e.message; }
}
function fomoView(F = FO()) { if (!F) return null; let eq = F.cash; const open = Object.values(F.pos).map(p => { const lq = (p.lots || []).reduce((a, l) => a + l.qty, 0), lc = (p.lots || []).reduce((a, l) => a + l.cost, 0), cost = p.cost + lc, v = (p.qty + lq) * (p.lastBid || p.avg); return {base: p.base, usdIn: r2(cost), entry: p.entry || p.avg, now: p.lastBid || p.avg, pnl: r2(v - cost), pct: r2((v / cost - 1) * 100), conf: p.conf, stopPct: p.stopPct, dayGain: p.dayGain, added: !!p.added, adds: p.adds || 0, wait: p.wait || '', at: p.at}; });
  for (const p of Object.values(F.pos)) eq += (p.qty + (p.lots || []).reduce((a, l) => a + l.qty, 0)) * (p.lastBid || p.avg);
  const old = F === S.fomoOld, since = F.v9From ? F.closed.slice(0, Math.max(0, F.closed.length - F.v9From.trades)) : F.closed;
  return {startUsd: F.startUsd, cash: r2(F.cash), equity: r2(eq), realized: r2(F.closed.reduce((a, b) => a + b.pnl, 0)), trades: F.closed.length, wins: F.closed.filter(x => x.pnl > 0).length, open, closed: F.closed.slice(0, 40), watching: fomoSt.seen, market: mkt.score, rules: F.off ? 'OFF' : old ? 'Dec 8 main-bot rules (comparison copy)' : S.rulesV9 ? 'Dec 9 memecoin rules' : 'main-bot rules (Dec 8)', error: F.off ? 'OFF since Dec 9 11 PM CT (owner: only the FOMO bot runs)' : fomoSt.err,
    plans: Object.entries(F.plan || {}).map(([s, P]) => ({base: s, signal: P.sig, limit: P.L, min: Math.round((now() - P.at) / 60e3)})),
    sinceSwitch: F.v9From ? {at: F.v9From.at, startEquity: F.v9From.equity, realized: r2(since.reduce((a, b) => a + b.pnl, 0)), trades: since.length, wins: since.filter(x => x.pnl > 0).length} : old ? {at: F.startedAt, startEquity: F.startUsd} : null};
}

// Owner Dec 8 10:28 AM CT: "mimic our wallet ... trading like it has our money". The 3 stock paper books restart at the
// REAL meme wallet's value (read from the live server's breaker reading: one small GET, at startup only). The $100 run
// is archived in S.archive100 (kept, shown on request). Paper only.
async function mirrorWallet() {
  if (S.mirrorV === 1) return;
  let w = null;
  try { const r = await fetch('https://memebot-live-bots.onrender.com/state/audit-data/breaker.json', {signal: AbortSignal.timeout(15000)}); const j = await r.json(); w = +j.current; } catch (e) {}
  if (!(w > 5)) { if (!S.mirrorWarned) say('Wallet mirror: could not read the real wallet value yet, will retry'); S.mirrorWarned = 1; return; }
  w = r2(w);
  S.archive100 = {at: now(), stk: S.stk, fomo: S.fomo, fomoAll: S.fomoAll};
  const fresh = () => ({startUsd: w, cash: w, pos: {}, closed: [], lostToday: {}, day: '', startedAt: now()});
  S.stk = {...fresh(), equity: [], fee: 0, slip: 0.0005};
  S.fomo = fresh(); S.fomoAll = fresh(); S.mirrorV = 1; S.mirrorUsd = w;
  say(`Wallet mirror: all 3 stock paper books restarted at the real wallet value $${w} (the $100 run is archived)`);
  await save();
}
// Owner Dec 10 6:37 PM CT: "Stop tying the paper trading to the bot" + "stop running the paper, but you're wasting memory".
// The stock FOMO book now IS the real account: it starts from the real Alpaca cash/value, decides on its own, and every buy/sell
// goes straight to Alpaca (the live module places it, sized as the same share of the account, with the $10 daily loss stop,
// -25% hard stop and kill switch). No paper books run; paper history is reduced to a small summary to save memory.
// Per-stock loss pauses keep only real losses (CNEY). While nothing is open, the book's cash is synced to the real cash.
// Owner Dec 10 8:49 PM CT: each open trade card should look like a stock app (name, big price, today and after-hours change,
// price chart). Display data only, refreshed every 2 min per held stock: company name, previous close, today's close, and
// today's 5-min IEX bars plus the bot's own live quote bars.
// After-the-sale record (owner Dec 11 5:37 AM CT "We probably sold way too early"): for every stock sale, note the price
// 30 min, 1 h and 4 h later plus the best price seen in those 4 h, so exit rules can be replayed on real numbers.
// Read-only: one Alpaca snapshot call per 2 min for all open records. /state stocks.after, log 'AFTER SALE'.
function afterAdd(sym, exit, why, pnl, t = now()) {   // t = sale time; one record per sale (Dec 11 fix: live sales were re-added every 2 min)
  S.after ||= []; if (S.after.some(x => x.sym === sym && Math.abs(x.t - t) < 180e3)) return;
  S.after.unshift({sym, t, exit, why, pnl: r2(pnl), p30: null, p60: null, p240: null, hi: exit, lo: exit}); S.after.length = Math.min(S.after.length, 120);
}
let afterAt = 0;
async function afterCheck() {
  if (now() - afterAt < 120e3) return; afterAt = now();
  for (const c of live ? live.view().closed || [] : []) if (c.base && c.at && now() - c.at < 4 * 36e5 && c.exit) afterAdd(c.base, c.exit, c.why, c.pnl, c.at);
  S.after = (S.after || []).filter((x, i, a) => a.findIndex(y => y.sym === x.sym && Math.abs(y.t - x.t) < 180e3) === i);
  const due = (S.after || []).filter(x => x.p240 == null && now() - x.t < 5 * 36e5); if (!due.length) return;
  const sess = stkSession(); if (sess === 'closed') return;
  try {
    const syms = [...new Set(due.map(x => x.sym))];
    const sn = await alpaca(`https://data.alpaca.markets/v2/stocks/snapshots?feed=${sess === 'overnight' ? 'overnight' : 'iex'}&symbols=` + syms.join(','));
    for (const x of due) {
      const q = sn?.[x.sym]?.latestQuote, tr = sn?.[x.sym]?.latestTrade; let px = q && +q.bp > 0 && +q.ap >= +q.bp && (+q.ap - +q.bp) / +q.bp < 0.10 ? (+q.bp + +q.ap) / 2 : +tr?.p || 0;
      if (!(px > 0)) continue; px = +px.toFixed(4);
      x.hi = Math.max(x.hi, px); x.lo = Math.min(x.lo, px); const age = now() - x.t;
      for (const [k, m] of [['p30', 30], ['p60', 60], ['p240', 240]]) if (x[k] == null && age >= m * 60e3) { x[k] = px;
        say(`AFTER SALE ${x.sym}: sold $${x.exit} (${x.why}); ${m} min later $${px} (${r2((px / x.exit - 1) * 100)}%), best since $${x.hi} (${r2((x.hi / x.exit - 1) * 100)}%)`); }
    }
  } catch (e) { console.log('after-sale check: ' + e.message); }
}
const cards = {};
async function posCards() {
  if (!live) return; const syms = live.view().open.map(p => p.base);
  for (const k of Object.keys(cards)) if (!syms.includes(k)) delete cards[k];
  for (const sym of syms) {
    const c = (cards[sym] ||= {t: 0}); if (now() - c.t < 120e3) continue; c.t = now();
    try { if (!c.name) { const a = await alpaca('https://api.alpaca.markets/v2/assets/' + sym); c.name = a.name || ''; } } catch (e) {}
    try { const sn = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/snapshot?feed=iex`); c.prevClose = sn?.prevDailyBar?.c ?? null; c.dayClose = sn?.dailyBar?.c ?? null; c.dayDate = sn?.dailyBar?.t ?? null; } catch (e) {}
    try { const day = new Date().toLocaleDateString('en-CA', {timeZone: 'America/New_York'}), start = new Date(now() - 20 * 3600e3).toISOString();
      const j = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=5Min&feed=iex&limit=300&start=${start}`);
      const pts = (j.bars || []).map(b => [Date.parse(b.t), b.c]);
      const last = pts.length ? pts[pts.length - 1][0] : 0; for (const b of qMem[sym] || []) if (b.m > last + 60e3) pts.push([b.m, b.c]);
      c.chart = pts.slice(-300).map(([t, v]) => [t, +(+v).toPrecision(6)]); } catch (e) {}
  }
}
function realOnly() {
  if (!live || !process.env.STOCK_LIVE) return;
  const v = live.view(), a = v.account; if (!a || !(a.equity > 0)) return;
  if (!S.realOnlyV) {
    if (v.open.length || Object.keys(FO().pos).length) return;   // wait until nothing is open
    const sum = F => F ? {startUsd: F.startUsd, cash: r2(F.cash), trades: F.closed.length, wins: F.closed.filter(x => x.pnl > 0).length, realized: r2(F.closed.reduce((x, y) => x + y.pnl, 0)), last: F.closed.slice(0, 10)} : null;
    S.paperArchive = {at: now(), fomo: sum(S.fomo), fomoAll: sum(S.fomoAll), fomoOld: sum(S.fomoOld)};
    delete S.fomoAll; delete S.fomoOld; delete S.archive100;
    const keep = {}; for (const c of v.closed || []) if (c.pnl < 0 && S.stkMem?.[c.base] && !keep[c.base]) keep[c.base] = S.stkMem[c.base];
    S.stkMem = keep;
    S.fomo = {startUsd: r2(a.equity), cash: r2(a.cash), pos: {}, closed: [], lostToday: {}, day: '', startedAt: now(), real: true, v9From: null};
    S.realOnlyV = 1;
    say(`Stock bot now trades the REAL Alpaca account on its own (no paper book): start $${r2(a.equity)}, cash $${r2(a.cash)}; loss pauses kept: ${Object.keys(keep).join(', ') || 'none'}`);
    save();
  } else if (!v.open.length && !Object.keys(FO().pos).length) FO().cash = r2(a.cash);
}
let live = null;   // real-money stock module, created below; does nothing unless STOCK_LIVE=on
const stkOn = () => !!(process.env.ALPACA_KEY && process.env.ALPACA_SECRET);
async function stocksCycle() {
  if (!stkOn()) return;
  await mirrorWallet();
  if (S.mirrorV === 1) switchToV9();
  if (!confHist._loaded) { await confHistLoad(); Object.defineProperty(confHist, '_loaded', {value: true}); }
  await confHistSave();
  offBooks();
  realOnly();
  posCards().catch(() => {});
  afterCheck().catch(() => {});
  uniSweep().catch(() => {});
  S.stk ||= {startUsd: STK_START, cash: STK_START, pos: {}, closed: [], equity: [], startedAt: now(), fee: 0, slip: 0.0005};
  const B = S.stk;
  try {
    if (!stk.clock || now() - stk.clockAt > 5 * 60e3) {
      // Clock + account status only (GET). Tries the paper address first; if the keys are live keys, the live address
      // answers instead. Either way this file has no order code, so nothing can be bought or sold for real.
      let base = stk.base || process.env.ALPACA_TRADING_URL || 'https://paper-api.alpaca.markets';
      try { stk.clock = await alpaca(base + '/v2/clock'); }
      catch (e) {
        if (stk.base || !/401|403/.test(e.message)) throw e;
        base = 'https://api.alpaca.markets';
        try { stk.clock = await alpaca(base + '/v2/clock'); } catch (e2) { throw new Error(e.message + ' on both the paper and live addresses: check the key and secret are a matching pair, with no spaces'); }
      }
      stk.base = base; stk.clockAt = now();
      if (!stk.keyOk) { stk.keyOk = true; const a = await alpaca(base + '/v2/account').catch(() => null); say(`Alpaca key OK: ${base.includes('paper') ? 'PAPER keys' : 'LIVE keys (real stock orders only if STOCK_LIVE=on)'}${a ? ', account ' + a.status : ''}. Session now: ${SESSION_NAME[stkSession()]}`); }
    }
    const sess = stkSession(); stk.session = sess;
    live ||= makeLive({getS: () => S, say, save, session: stkSession, onTp});
    await live.account();
    const held = Object.keys(B.pos).filter(k => !k.endsWith(':last'));
    if (sess === 'closed') { for (const s of STK_SYMS) stkSig[s] = {base: s, why: 'market closed', at: now()}; return; }
    const syms = [...new Set([...STK_SYMS, ...held.map(k => k.slice(4))])];
    // Prices: quotes (bid/ask) so the spread is paid. Overnight uses Alpaca's free "overnight" feed (indicative quotes).
    const feed = sess === 'overnight' ? 'overnight' : 'iex';
    const q = await alpaca(`https://data.alpaca.markets/v2/stocks/quotes/latest?feed=${feed}&symbols=` + syms.join(','));
    for (const [sym, x] of Object.entries(q.quotes || {})) {
      const bid = +x.bp, ask = +x.ap;
      if (bid > 0 && ask > 0 && ask >= bid && (ask - bid) / bid < 0.02) ticks['STK:' + sym] = {bid, ask, last: (bid + ask) / 2, t: Date.parse(x.t)};
    }
    stk.lastPrices = now();
    manage(B);                                                         // stops/targets run in every session (as limit sells at the bid)
    updateMarket();
    await fomoCycle(sess);
    if (!S.realOnlyV) { await fomoCycle(sess, FA(), true); await fomoCycle(sess, FOLD(), false, false); }   // paper books (off once real-only)
    if (sess === 'overnight') {
      // Overnight: Alpaca's free "overnight" quotes are real time, but its overnight bars/trades are 15 min late.
      // So the bot builds its own 15-min candles from the live quote midpoint (checked every minute).
      // The trend still comes from the 1-hour chart (regular + extended hours). No volume overnight, so the volume
      // check is replaced by a tight-spread check (spread under 0.5%), and buys are limit-style at the ask.
      for (const sym of STK_SYMS) {
        const key = 'STK:' + sym, c = candles[key] ||= {}, t = ticks[key];
        if (t) { (c.q ||= []).push({t: now(), p: (t.bid + t.ask) / 2}); c.q = c.q.filter(x => now() - x.t < 4 * 3600e3); }
        try {
          if (!c.t60 || now() - c.t60 > 60 * 60e3) { const start = new Date(now() - 30 * 86400e3).toISOString(); const j = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=1Hour&feed=iex&limit=1000&sort=desc&start=${start}`); c.h1 = (j.bars || []).reverse().map(b => ({t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v})).slice(-120); c.t60 = now(); }
        } catch (e) { stk.err = e.message; }
        const sg = overnightSignal(c, t);
        stkSig[sym] = {base: sym, why: sg.ok ? 'BUY (overnight, live quotes, limit at the ask)' : 'overnight: ' + sg.why, at: now()};
        if (sg.ok && BRK_ON) { buy({pair: key, base: sym}, sg, B); }
      }
    }
    else for (const sym of STK_SYMS) {
      const key = 'STK:' + sym, c = candles[key] ||= {};
      try {
        const start = new Date(now() - 30 * 86400e3).toISOString();
        if (!c.t15 || now() - c.t15 > 15 * 60e3) { const j = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=15Min&feed=iex&limit=1000&sort=desc&start=${start}`); c.m15 = (j.bars || []).reverse().map(b => ({t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v})).slice(-120); c.t15 = now(); }
        if (!c.t60 || now() - c.t60 > 60 * 60e3) { const j = await alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=1Hour&feed=iex&limit=1000&sort=desc&start=${start}`); c.h1 = (j.bars || []).reverse().map(b => ({t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v})).slice(-120); c.t60 = now(); }
      } catch (e) { stk.err = e.message; continue; }
      const sg = signal({pair: key});
      const why = sg.ok && !ticks[key] ? 'no clean quote right now' : sg.why;
      stkSig[sym] = {base: sym, why: why === 'BUY' ? `BUY (${SESSION_NAME[sess]}, limit at the ask)` : why, at: now()};
      if (sg.ok && ticks[key] && BRK_ON) { buy({pair: key, base: sym}, sg, B); }
    }
    const last = B.equity[B.equity.length - 1];
    if (!last || now() - last.t > 15 * 60e3) { B.equity.push({t: now(), v: r2(equity(B))}); B.equity = B.equity.slice(-700); }
    stk.err = '';
  } catch (e) { if (stk.err !== e.message) say('stocks: ' + e.message); stk.err = e.message; }
}

// ---------- loop ----------
const lastSig = {};
async function cycle() {
  try {
    // Owner Dec 8 6:42 AM CT: "only focus on stocks". Crypto paper trading is OFF (set CRYPTO=on to bring it back);
    // its trade history stays saved and is still shown, no new crypto requests are made.
    if (CRYPTO_ON) {
    if (!universe.length || now() - stats.lastUniverse > 6 * 3600e3) await refreshUniverse();
    await refreshTicks();
    manage();
    }
    for (const p of CRYPTO_ON ? universe : []) {
      try { await refreshCandles(p); } catch (e) { continue; }
      const s = signal(p); lastSig[p.pair] = {base: p.base, why: s.why, at: now()};
      if (s.ok) buy(p, s);
    }
    await stocksCycle();
    const eq = equity(); const last = S.equity[S.equity.length - 1];
    if (!last || now() - last.t > 15 * 60e3) { S.equity.push({t: now(), v: r2(eq)}); S.equity = S.equity.slice(-700); await save(); }
  } catch (e) { say('cycle error: ' + e.message); }
}
let cpuPrev = process.cpuUsage(), cpuT = now(), cpuPct = 0;
setInterval(() => { const d = process.cpuUsage(cpuPrev); cpuPct = (d.user + d.system) / 1000 / (now() - cpuT) * 100; cpuPrev = process.cpuUsage(); cpuT = now(); }, 60e3);

function view() {
  const m = process.memoryUsage();
  const open = Object.entries(S.pos).filter(([k]) => !k.endsWith(':last')).map(([pair, p]) => { const bid = ticks[pair]?.bid || p.entry; const v = p.qty * bid * (1 - FEE); return {base: p.base, pair, entry: p.entry, now: bid, usdIn: r2(p.cost), value: r2(v), pnl: r2(v - p.cost), pct: r2((v / p.cost - 1) * 100), stop: p.stop, stopPct: r2((p.stop / p.entry - 1) * 100), tp1: p.tp1Done ? null : p.tp1, at: p.at}; });
  const realized = S.closed.reduce((a, b) => a + b.pnl, 0), wins = S.closed.filter(x => x.pnl > 0).length;
  return {mode: 'PAPER', strat: STRAT, updated: now(), startedAt: S.startedAt, startUsd: S.startUsd, cash: r2(S.cash), equity: r2(equity()), realized: r2(realized), trades: S.closed.length, wins,
    open, closed: S.closed.slice(0, 50), equityCurve: S.equity.slice(-200), watching: Object.values(lastSig), log: S.log.slice(0, 40), real,
    keySet: !!process.env.KRAKEN_API_KEY, cryptoOn: CRYPTO_ON,
    stocks: !stkOn() ? {on: false} : (() => { const B = S.stk || {pos: {}, closed: [], equity: [], cash: STK_START, startUsd: STK_START};
      const op = Object.entries(B.pos).filter(([k]) => !k.endsWith(':last')).map(([pair, p]) => { const bid = ticks[pair]?.bid || p.entry; const v = p.qty * bid; return {base: p.base, entry: p.entry, now: bid, usdIn: r2(p.cost), pnl: r2(v - p.cost), pct: r2((v / p.cost - 1) * 100), stop: p.stop, stopPct: r2((p.stop / p.entry - 1) * 100), tp1: p.tp1Done ? null : p.tp1, at: p.at}; });
      return {on: true, session: SESSION_NAME[stk.session || stkSession()], startUsd: B.startUsd, startedAt: B.startedAt, cash: r2(B.cash), equity: r2(equity(B)), trades: B.closed.length, wins: B.closed.filter(x => x.pnl > 0).length, open: op, closed: B.closed.slice(0, 50), watching: Object.values(stkSig), live: live ? live.view(ticks) : null, cards, fomo: fomoView(), fomoAll: S.realOnlyV ? null : fomoView(FA()), fomoOld: S.realOnlyV ? null : fomoView(FOLD()), realOnly: !!S.realOnlyV, after: (S.after || []).slice(0, 40), planLog: (S.planLog || []).slice(0, 40), universe: {on: UNI_ON, listed: uni.syms.length, scanned: uni.scanned, quoted: uni.quoted, up5: uni.up5, tradable: uni.hits.length, at: uni.sweepAt, err: uni.err, top: uni.hits.slice(0, 20).map(g => ({sym: g.symbol, ch: r2(g.percent_change), price: g.price}))}, paperArchive: S.paperArchive || null, mirrorUsd: S.mirrorUsd || null, reqLastHour: stk.reqHour, errLastHour: stk.errHour, lastPrices: stk.lastPrices, error: stk.err || (BRK_ON ? '' : 'Breakout bot OFF since Dec 9 11 PM CT (owner: only the FOMO bot runs)'), breakoutOn: BRK_ON}; })(),
    load: {memoryMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576), cpuPct: Math.round(cpuPct * 10) / 10, krakenReqLastHour: stats.reqHour, krakenErrLastHour: stats.errHour, krakenReqTotal: stats.reqTotal, lastPrices: stats.lastTick, kv: stats.kvNote}};
}

let baseBot = null, bscBot = null; // Base + BNB Chain paper bots, started after load()
http.createServer((req, res) => {
  const h = {'access-control-allow-origin': '*', 'cache-control': 'no-store'};
  if (req.url.startsWith('/base/state')) { res.writeHead(200, {...h, 'content-type': 'application/json'}); res.end(JSON.stringify(baseBot ? baseBot.view() : {on: false})); }
  else if (req.url === '/base' || req.url.startsWith('/base?') || req.url === '/base/') { res.writeHead(200, {...h, 'content-type': 'text/html; charset=utf-8'}); res.end(basePage()); }
  else if (req.url.startsWith('/bsc/state')) { res.writeHead(200, {...h, 'content-type': 'application/json'}); res.end(JSON.stringify(bscBot ? bscBot.view() : {on: false})); }
  else if (req.url === '/bsc' || req.url.startsWith('/bsc?') || req.url === '/bsc/') { res.writeHead(200, {...h, 'content-type': 'text/html; charset=utf-8'}); res.end(basePage('bsc')); }
  else if (req.url.startsWith('/state')) { res.writeHead(200, {...h, 'content-type': 'application/json'}); res.end(JSON.stringify(view())); }
  else if (req.url.startsWith('/confhist')) { const q = new URL(req.url, 'http://x').searchParams.get('sym'); res.writeHead(200, {...h, 'content-type': 'application/json'}); res.end(JSON.stringify({cols: ['minute (unix/60)', 'confidence', 'price', 'momentum/30', 'trend/30', 'volume/25', 'spread/15', 'market', 'held'], data: q ? {[q]: confHist[q] || []} : confHist})); }
  else if (req.url.startsWith('/health')) { res.writeHead(200, h); res.end('ok'); }
  else { res.writeHead(302, {...h, location: 'https://memebot-practice.onrender.com/dashboard.html#kraken'}); res.end(); }
}).listen(PORT, () => say(`Kraken paper bot up on ${PORT}. Crypto: PAPER ONLY (no Kraken order code). Real stock orders: ${process.env.STOCK_LIVE === 'on' ? 'ON' : 'off (STOCK_LIVE not on)'}. Key ${process.env.KRAKEN_API_KEY ? 'set (read-only use)' : 'not set'}. Stocks (Alpaca data) ${stkOn() ? 'ON' : 'off until ALPACA_KEY is set'}.`));

// Free Render services sleep after 15 min with no visits; a visit to our own public address every 10 min keeps it awake.
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 10 * 60e3);

// Half limit at target filled on Alpaca: take the same share off the bot's book (the rest keeps the +3% floor and the trail).
function onTp(sym, frac, avg, why) { const F = FO(), p = F?.pos[sym]; if (!p || !(frac > 0)) return;
  const q = p.qty * Math.min(1, frac), c = p.cost * Math.min(1, frac), got = q * avg; F.cash += got; p.qty -= q; p.cost -= c; p.halfDone = true;
  F.closed.unshift({base: sym, at: now(), heldMin: Math.round((now() - p.at) / 60e3), entry: p.entry, exit: avg, usdIn: r2(c), pnl: r2(got - c), pct: r2((got / c - 1) * 100), why}); F.closed.length = Math.min(F.closed.length, 200);
  say(`FOMO STOCK SELL ${sym} half +$${r2(got - c)} (${why})`); afterAdd(sym, avg, why, got - c);
  if (p.qty * avg < 0.5) delete F.pos[sym]; }
await load();
// Base memecoin PAPER bot (owner Dec 8): same process, so no extra free Render hours. BASE=off turns it off.
baseBot = process.env.BASE === 'off' ? null : startBase({kvCmd});
// BNB Chain PAPER bot (owner Dec 11 "add all"): same rules, own book (KV bsc:paper:v1), no real money. BSC=off turns it off.
bscBot = process.env.BSC === 'off' ? null : startBase({kvCmd, chain: 'bsc'});
if (stkOn()) { live = makeLive({getS: () => S, say, save, session: stkSession, onTp}); live.account().then(() => live.reconcile()).catch(() => {}); }
await cycle(); setInterval(cycle, 60e3);
// Book = real account (Dec 11 fix): a trade sold only on Alpaca (the -25% emergency stop, or a buy that never filled) stayed in
// the bot's book (WNW), which blocked new buys with "no paper cash". Every 15 s: a book trade older than 5 min with no real
// position is closed at the real sale price (or the last price). Also attaches the half limit to real positions missing it.
function bookSync(F) {
  const v = live.view(); if (!v.on || v.keyLive !== true) return; const open = new Set((v.open || []).map(o => o.base));
  for (const [sym, p] of Object.entries(F.pos)) {
    if (open.has(sym)) { if (p.tgt) live.setTp(sym, p.tgt); continue; }
    if (now() - p.at < 5 * 60e3) continue;
    const c = (v.closed || []).find(x => x.base === sym && x.at >= p.at - 60e3), exit = c?.exit || p.lastBid || p.entry;
    const qty = p.qty + (p.lots || []).reduce((a, l) => a + l.qty, 0), cost = p.cost + (p.lots || []).reduce((a, l) => a + l.cost, 0), got = qty * exit, why = 'closed on Alpaca' + (c?.why ? ': ' + c.why : ' (no real shares)');
    F.cash += got; F.closed.unshift({base: sym, at: now(), heldMin: Math.round((now() - p.at) / 60e3), entry: p.entry, exit, usdIn: r2(cost), pnl: r2(got - cost), pct: r2((got / cost - 1) * 100), why}); F.closed.length = Math.min(F.closed.length, 200);
    delete F.pos[sym]; say(`FOMO book: ${sym} removed (${why}), ${got - cost >= 0 ? '+' : ''}$${r2(got - cost)}`);
  }
}
// Fast profit lock (owner Dec 11 10:01 AM CT "add something now that'll save us from those losses this morning"): every 15 s,
// on Alpaca's own position price, a trade that has been up 4%+ sells when it falls to its +3% floor or its trail (same levels
// as the 1-minute rules). GNLN #2 dropped through the +3% floor between 1-minute checks and sold at -3.8%. Never sells at a loss.
setInterval(() => { try {
  if (!live || process.env.STK_FAST_LOCK === 'off') return; const F = FO(), sess = stkSession(); if (sess === 'closed') return;
  bookSync(F);
  for (const o of live.view().open || []) {
    const sym = o.base, p = F.pos[sym]; if (!p || o.src !== 'alpaca' || !(o.now > 0) || now() - (o.priceAt || 0) > 30e3 || (p.lots || []).length) continue;
    const px = o.now; p.high = Math.max(p.high || p.entry, px);
    const best = p.high / p.entry - 1; if (best < R9.floorAt) continue;
    const trail = trailPct(p), stop = Math.max(p.entry * (1 + R9.floor), p.high * (1 - trail / 100));
    const pnl = p.qty * px - p.cost; if (px > stop || pnl <= 0) continue;
    const why = stop > p.entry * (1 + R9.floor + 0.005) ? `trail after +4% (${trail}% under the best), 15-s check` : 'profit floor +3% (after +4%), 15-s check';
    live.onSell({sym, frac: 1, why, bid: px, sess}).catch(e => say('LIVE error: ' + e.message));
    const got = p.qty * px; F.cash += got; F.closed.unshift({base: sym, at: now(), heldMin: Math.round((now() - p.at) / 60e3), entry: p.entry, exit: px, usdIn: r2(p.cost), pnl: r2(got - p.cost), pct: r2((got / p.cost - 1) * 100), why});
    F.closed.length = Math.min(F.closed.length, 200); delete F.pos[sym]; say(`FOMO STOCK SELL ${sym} +$${r2(got - p.cost)} (${why})`); afterAdd(sym, px, why, got - p.cost);
    if (p.planS) planNote(p.planS, sym, `real sold ${px} (${why})${p.planS.done ? '; plan had exited at ' + p.planS.exit : '; plan support was ' + p.planS.sup}`);
  }
} catch (e) { console.log('fast lock: ' + e.message); } }, 15e3);
// Data check (owner Dec 10 "Are you sure the market data is correct?"): compare the free IEX feed the bot trades on with the
// full-market SIP feed (free when 16+ min old). Logs 'DATA CHECK' every 30 min while the market is open. Read-only.
async function dataCheck() {
  if (!process.env.ALPACA_KEY || !['regular', 'after'].includes(stkSession())) return;
  const syms = ['SPY', 'QQQ', ...(fomoSt.movers || []).slice(0, 6).map(g => g.symbol)], end = new Date(now() - 17 * 60e3).toISOString();
  const day = new Date().toLocaleDateString('en-CA', {timeZone: 'America/New_York'}), start = new Date(`${day}T14:30:00Z`).toISOString();
  const out = [];
  for (const sym of syms) { try {
    const get = f => alpaca(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=1Min&feed=${f}&limit=1000&start=${start}&end=${end}`).then(j => j.bars || []);
    const [iex, sip] = [await get('iex'), await get('sip')], vol = b => b.reduce((a, x) => a + x.v, 0), lc = b => b[b.length - 1]?.c;
    const rv = b => { const n = b.length; if (n < 15) return null; const v5 = vol(b.slice(-5)) / 5, v10 = vol(b.slice(-15, -5)) / 10 || 1; return +(v5 / v10).toFixed(2); };
    const g = (fomoSt.movers || []).find(x => x.symbol === sym);
    out.push(`${sym}: price IEX ${lc(iex) ?? '-'} vs all ${lc(sip) ?? '-'}, volume IEX ${vol(iex)} vs all ${vol(sip)} (${vol(sip) ? (100 * vol(iex) / vol(sip)).toFixed(1) : '-'}%), 1-min bars ${iex.length} vs ${sip.length}, rel-vol IEX ${rv(iex)} vs all ${rv(sip)}${g ? `, day ${(+g.percent_change).toFixed(0)}%` : ''}`);
  } catch (e) { out.push(`${sym}: ${String(e.message || e).slice(0, 60)}`); } }
  console.log('DATA CHECK (IEX = what the bot sees, all = whole market, 17 min old): ' + out.join(' | '));
}
setTimeout(dataCheck, 90e3); setInterval(dataCheck, 30 * 60e3);
if (CRYPTO_ON) { await readReal(); setInterval(readReal, 5 * 60e3); }
