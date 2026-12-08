// Kraken PAPER bot (owner request Dec 7 2026). Runs on its OWN free Render service, never inside memebot-live-bots,
// so it cannot use the Solana bots' memory, CPU or Jupiter/Solana request limits. No npm packages: Node built-ins only.
//
// SAFETY: this file has NO order-placing code at all. The optional Kraken key is used for two read-only calls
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
    const keep = {...S, log: S.log.slice(0, 40), closed: S.closed.slice(0, 200), equity: S.equity.slice(-200)};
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
  const set = new Set([...universe.map(p => p.pair), ...Object.keys(S.pos)]);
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
function equity() { let e = S.cash; for (const [k, p] of Object.entries(S.pos)) e += p.qty * (ticks[k]?.bid || p.entry); return e; }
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
function buy(p, sig) {
  const t = ticks[p.pair]; if (!t) return;
  if (S.pos[p.pair]) return;
  if (S.pos[p.pair + ':last'] === sig.candleT) return;
  const eq = equity(); const usd = Math.min(S.cash, Math.max(5, eq * 0.10));
  if (usd < 5) return;
  const px = t.ask * (1 + SLIP), fee = usd * FEE, qty = (usd - fee) / px;
  let stop = sig.lo * 0.997; stop = Math.max(stop, px * 0.90); stop = Math.min(stop, px * 0.99);
  const R = px - stop;
  S.cash -= usd;
  S.pos[p.pair] = {base: p.base, entry: px, qty, cost: usd, stop, tp1: px + 2 * R, tp1Done: false, high: px, a1: sig.a1, at: now(), candleT: sig.candleT};
  say(`PAPER BUY ${p.base} $${r2(usd)} at ${px} (stop ${(stop / px * 100 - 100).toFixed(1)}%, first target +${(2 * R / px * 100).toFixed(1)}%)`);
}
function sell(pair, frac, why) {
  const pos = S.pos[pair]; const t = ticks[pair]; if (!pos || !t) return;
  const qty = pos.qty * frac, px = t.bid * (1 - SLIP), gross = qty * px, fee = gross * FEE, got = gross - fee;
  const costPart = pos.cost * (qty / pos.qty);
  S.cash += got; pos.qty -= qty; pos.cost -= costPart;
  const pnl = got - costPart;
  S.closed.unshift({base: pos.base, pair, at: now(), heldMin: Math.round((now() - pos.at) / 60e3), entry: pos.entry, exit: px, usdIn: r2(costPart), pnl: r2(pnl), pct: r2(pnl / costPart * 100), why});
  S.closed.length = Math.min(S.closed.length, 300);
  say(`PAPER SELL ${pos.base} ${frac < 1 ? Math.round(frac * 100) + '% ' : ''}at ${px}: ${pnl >= 0 ? '+' : ''}$${r2(pnl)} (${why})`);
  if (frac >= 1 || pos.qty * px < 0.5) { S.pos[pair + ':last'] = pos.candleT; delete S.pos[pair]; }
}
function manage() {
  for (const [pair, pos] of Object.entries(S.pos)) {
    if (pair.endsWith(':last')) continue;
    const t = ticks[pair]; if (!t) continue;
    const bid = t.bid; pos.high = Math.max(pos.high, bid);
    if (!pos.tp1Done && bid >= pos.tp1) { sell(pair, 1 / 3, 'first target +2R'); pos.tp1Done = true; pos.stop = Math.max(pos.stop, pos.entry * 1.015); }
    if (pos.tp1Done) pos.stop = Math.max(pos.stop, pos.high - 2.5 * pos.a1, pos.entry * 1.015);   // only ever moves up
    if (S.pos[pair] && bid <= pos.stop) sell(pair, 1, pos.tp1Done ? 'trailing stop' : 'stop');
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
    load: {memoryMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576), cpuPct: Math.round(cpuPct * 10) / 10, krakenReqLastHour: stats.reqHour, krakenErrLastHour: stats.errHour, krakenReqTotal: stats.reqTotal, lastPrices: stats.lastTick, kv: stats.kvNote}};
}

http.createServer((req, res) => {
  const h = {'access-control-allow-origin': '*', 'cache-control': 'no-store'};
  if (req.url.startsWith('/state')) { res.writeHead(200, {...h, 'content-type': 'application/json'}); res.end(JSON.stringify(view())); }
  else if (req.url.startsWith('/health')) { res.writeHead(200, h); res.end('ok'); }
  else { res.writeHead(302, {...h, location: 'https://memebot-practice.onrender.com/dashboard.html#kraken'}); res.end(); }
}).listen(PORT, () => say(`Kraken paper bot up on ${PORT}. PAPER ONLY, no order code. Key ${process.env.KRAKEN_API_KEY ? 'set (read-only use)' : 'not set'}.`));

// Free Render services sleep after 15 min with no visits; a visit to our own public address every 10 min keeps it awake.
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 10 * 60e3);

await load();
await cycle(); setInterval(cycle, 60e3);
await readReal(); setInterval(readReal, 5 * 60e3);
