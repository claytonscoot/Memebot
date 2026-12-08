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
import {makeLive} from './alpaca-live.mjs';

const PORT = Number(process.env.PORT || 10000);
const API = 'https://api.kraken.com';
const START_USD = Number(process.env.PAPER_START_USD || 100);
const FEE = Number(process.env.KRAKEN_TAKER_FEE || 0.004);
const SLIP = 0.0005;
const UNIVERSE_N = Number(process.env.KRAKEN_COINS || 15);
const STATE_KEY = 'kraken:paper:v1';
const STRAT = 'kr-v1';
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
let live = null;   // real-money stock module, created below; does nothing unless STOCK_LIVE=on
const stkOn = () => !!(process.env.ALPACA_KEY && process.env.ALPACA_SECRET);
async function stocksCycle() {
  if (!stkOn()) return;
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
    live ||= makeLive({getS: () => S, say, save, session: stkSession});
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
        if (sg.ok) { buy({pair: key, base: sym}, sg, B); live?.onSignal({sym, key, sg, sess, tick: t, ticks}).catch(e => say('LIVE error: ' + e.message)); }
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
      if (sg.ok && ticks[key]) { buy({pair: key, base: sym}, sg, B); live?.onSignal({sym, key, sg, sess, tick: ticks[key], ticks}).catch(e => say('LIVE error: ' + e.message)); }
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
    if (!universe.length || now() - stats.lastUniverse > 6 * 3600e3) await refreshUniverse();
    await refreshTicks();
    manage();
    for (const p of universe) {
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
    keySet: !!process.env.KRAKEN_API_KEY,
    stocks: !stkOn() ? {on: false} : (() => { const B = S.stk || {pos: {}, closed: [], equity: [], cash: STK_START, startUsd: STK_START};
      const op = Object.entries(B.pos).filter(([k]) => !k.endsWith(':last')).map(([pair, p]) => { const bid = ticks[pair]?.bid || p.entry; const v = p.qty * bid; return {base: p.base, entry: p.entry, now: bid, usdIn: r2(p.cost), pnl: r2(v - p.cost), pct: r2((v / p.cost - 1) * 100), stop: p.stop, stopPct: r2((p.stop / p.entry - 1) * 100), tp1: p.tp1Done ? null : p.tp1, at: p.at}; });
      return {on: true, session: SESSION_NAME[stk.session || stkSession()], startUsd: B.startUsd, startedAt: B.startedAt, cash: r2(B.cash), equity: r2(equity(B)), trades: B.closed.length, wins: B.closed.filter(x => x.pnl > 0).length, open: op, closed: B.closed.slice(0, 50), watching: Object.values(stkSig), live: live ? live.view(ticks) : null, reqLastHour: stk.reqHour, errLastHour: stk.errHour, lastPrices: stk.lastPrices, error: stk.err}; })(),
    load: {memoryMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576), cpuPct: Math.round(cpuPct * 10) / 10, krakenReqLastHour: stats.reqHour, krakenErrLastHour: stats.errHour, krakenReqTotal: stats.reqTotal, lastPrices: stats.lastTick, kv: stats.kvNote}};
}

http.createServer((req, res) => {
  const h = {'access-control-allow-origin': '*', 'cache-control': 'no-store'};
  if (req.url.startsWith('/state')) { res.writeHead(200, {...h, 'content-type': 'application/json'}); res.end(JSON.stringify(view())); }
  else if (req.url.startsWith('/health')) { res.writeHead(200, h); res.end('ok'); }
  else { res.writeHead(302, {...h, location: 'https://memebot-practice.onrender.com/dashboard.html#kraken'}); res.end(); }
}).listen(PORT, () => say(`Kraken paper bot up on ${PORT}. Crypto: PAPER ONLY (no Kraken order code). Real stock orders: ${process.env.STOCK_LIVE === 'on' ? 'ON' : 'off (STOCK_LIVE not on)'}. Key ${process.env.KRAKEN_API_KEY ? 'set (read-only use)' : 'not set'}. Stocks (Alpaca data) ${stkOn() ? 'ON' : 'off until ALPACA_KEY is set'}.`));

// Free Render services sleep after 15 min with no visits; a visit to our own public address every 10 min keeps it awake.
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 10 * 60e3);

await load();
if (stkOn()) { live = makeLive({getS: () => S, say, save, session: stkSession}); live.account().then(() => live.reconcile()).catch(() => {}); }
await cycle(); setInterval(cycle, 60e3);
await readReal(); setInterval(readReal, 5 * 60e3);
