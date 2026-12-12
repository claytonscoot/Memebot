// STEADY swing bot: trades ONE coin (by contract address, never by name) on Jupiter.
// Separate from the JIMMY bot: own config, own state, own wallet secret, own live switch.
// Strategy: buy when market cap falls to the bounce level, sell 30-50% higher, hard stop below.
// HARD CAP: never has more than $20 of real money in a trade, whatever the config says.
//
// PAPER mode (default): fake money, real prices. No wallet, no key, nothing signed.
// LIVE mode needs ALL of these, or it stays on paper:
//   - env LIVE_TRADING = "on"   (GitHub repo variable STEADY_LIVE, set by the owner by hand)
//   - env BOT_PRIVATE_KEY       (GitHub secret STEADY_BOT_KEY: a NEW wallet that only holds bot money)
// It refuses to run live with the owner's main Phantom wallet.
//
// Rules it always follows:
//   - one position at a time, never buys more while holding (no averaging down)
//   - buys only at or under the bounce level, and only above the stop level
//   - after a stop loss, waits for the price to recover above the level before buying again
//   - take profit, hard stop loss, max hold time
//   - max slippage and max price impact on every swap
//   - daily loss limit (no more buys that day), total loss limit (no more buys at all)
import fs from 'node:fs';
import {BroadcastChannel} from 'node:worker_threads';
import {perfMeter} from './perfmeter.mjs';
import {cmLoad, cmMerge, cmSave, cmExtract} from './coinmem.mjs';
import {fenceProblem as fenceProblemX} from './fence.mjs';
import {SWSTOP_VERSION, SWSTOP_MIN, SWSTOP_CEIL, swingStopFor, swingTooBig, swCeilFor, swMinFor, momSignal, momBreakout, momStopNow, momKeepLevel, MOM_KEEP_FRAC, MOM_KEEP_AT, MOM_VERSION, MOM_TRAIL_PCT, MOM_TRAIL_AT, MOM_BE_PCT, momLostToday, minMcBlocks, minLossHolds} from './xs.mjs';
import {ltpClient, ltpPlan, ltpRead, LTP_VERSION} from './ltp.mjs';
import {ltpCheck, LTPC_VERSION} from './ltpcheck.mjs';
const LTP_COSIGN = process.env.LTP_COSIGN !== 'off'; // owner Dec 5 8:34 AM CT "Yes to all 3"
import {XS_VERSION, XS_COST, XS_NET, XS_HORIZON, XS_POL, xsNewPol, xsStepPure, CMP_EVERY, cmpNew, cmpStep, cmpCompact, demandSnap, demandAdj, aboveLow6hPure, low6hInfo, sizeScore, sizePct, VC_VERSION, countsAsLosingBuy, dailyBuyLimitHit, BUYLIM_VERSION, capFirstBuy, COIN_CAP_USD, big85Spend, BIG85_ON, BIG85_CONF, BIG85_CASH_PCT} from './xs.mjs';
// Review (Dec 3, request priority): every bot thread and the server share one channel. While any bot is selling to
// protect a position, lower-priority calls everywhere (entries, leftover checks, chart lines, wallet audits) hold back
// so the sell gets the shared Jupiter/Solana request budget first.
const PRIO = new BroadcastChannel('memebot-priority'); PRIO.unref?.();
const exitsNow = new Map(); // bot id -> until
let MEMLV = 0, MEMAT = 0; // server memory load level (MB-50): 3 = critical, new buys wait; sells never affected
if (process.env.MOCK_MARKET && process.env.MOCK_MEMLV) { MEMLV = +process.env.MOCK_MEMLV; MEMAT = 8.64e15; } // tests only
PRIO.onmessage = e => { const m = e.data || {}; if (m.type === 'exit') exitsNow.set(m.id, m.until); else if (m.type === 'exitDone') exitsNow.delete(m.id); else if (m.type === 'mem') { MEMLV = m.level | 0; MEMAT = Date.now(); } };
const exitBusy = () => { const t = Date.now(); for (const [k, u] of exitsNow) if (u < t) exitsNow.delete(k); return exitsNow.size > 0; };

const STATE_FILE = process.argv[2] || 'steady.json';
// ---------- MB-03 (Dec 3): central cash reservation ----------
// All bots share one wallet. Before a buy or add, a bot reserves its dollars in one shared file under a short file
// lock, so two bots acting in the same second can't both spend the same SOL. A reservation is held while the trade is
// in flight and for 60 s after it settles (the shared wallet reading can lag that long), then it expires on its own.
const RSV_FILE = process.env.STATE_ROOT ? process.env.STATE_ROOT + '/cash-reservations.json' : null, RSV_ID = STATE_FILE;
function rsvLocked(fn) {
  const lock = RSV_FILE + '.lock', nap = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 300; i++) {
    let fd = null;
    try { fd = fs.openSync(lock, 'wx'); } catch (e) { if (e.code !== 'EEXIST') throw e; try { if (Date.now() - fs.statSync(lock).mtimeMs > 30e3) fs.unlinkSync(lock); } catch (e2) {} Atomics.wait(nap, 0, 0, 10); continue; }
    fs.closeSync(fd);
    try { let R = {}; try { R = JSON.parse(fs.readFileSync(RSV_FILE, 'utf8')); } catch (e) {} for (const [kk, v] of Object.entries(R)) if (!v || v.until < Date.now()) delete R[kk]; const out = fn(R); fs.writeFileSync(RSV_FILE, JSON.stringify(R)); return out; }
    finally { try { fs.unlinkSync(lock); } catch (e) {} }
  }
  throw new Error('cash reservation is busy');
}
// Returns how much of `want` this bot may spend given `cash` on hand, after other bots' live reservations.
function reserveCash(want, cash, kind) {
  if (!RSV_FILE) return {grant: want, others: 0};
  return rsvLocked(R => { let others = 0; for (const [kk, v] of Object.entries(R)) if (kk !== RSV_ID) others += v.usd || 0; const grant = Math.max(0, Math.min(want, cash - others)); R[RSV_ID] = {usd: grant, kind, at: Date.now(), until: Date.now() + 5 * 60e3}; return {grant, others}; });
}
function releaseCash(holdMs) { if (!RSV_FILE) return; try { rsvLocked(R => { if (!R[RSV_ID]) return; if (holdMs > 0) R[RSV_ID].until = Date.now() + holdMs; else delete R[RSV_ID]; }); } catch (e) {} }
// A new reservation also never replaces one that is still waiting on an unresolved transaction (S.pendingTx blocks new sends anyway).
const CONFIG_FILE = process.env.CONFIG_FILE || new URL('./steady-config.json', import.meta.url); // other coins: CONFIG_FILE=bot/<coin>-config.json
const RUN_SECONDS = Number(process.env.RUN_SECONDS ?? 270); // 0 = run forever (always-on server)
const TICK_MS = Number(process.env.TICK_MS || 15000);
const JUP = process.env.JUP_API || 'https://lite-api.jup.ag';
const SOL = 'So11111111111111111111111111111111111111112';
const MAIN_WALLET = {start: '5k', end: 'fQ'};
const HARD_CAP_USD = 25; // most real money one bot will ever put into one trade, and its total loss limit (wallet ~$84 since Dec 2 20:37, 6 bots) // owner's main Phantom wallet (5k…fQ): never trade with it

const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
const DBO_CFG = cfg.kind === 'dbo' && cfg.dbo && [cfg.dbo.closeAt, cfg.dbo.validUntil, cfg.dbo.maxEntry, cfg.dbo.stopPx].every(Number.isFinite) && cfg.dbo.stopPx > 0 && cfg.dbo.stopPx < cfg.dbo.maxEntry ? cfg.dbo : null; // dbo-live-v1: this bot's one breakout signal
const SCREENER_BOT = /[\\/](auto|bounce)-data[\\/]/.test(String(CONFIG_FILE)); // auto-added or bounce-watch coin (not one of the owner's own bots)
const MINMC_ON = true, MINMC_ALL = true, MINMC_USD = Number(process.env.MINMC_USD || 5e5); // mc500-v1 (owner Dec 9 7:47 AM CT "move the requirement down to 500k mc", all bots; was $1M). minmc-v1 ON for screener/bounce coins (owner Dec 4 6:39 PM CT); owner bots spared
cfg.buySize = Math.min(cfg.buySize, HARD_CAP_USD); cfg.budget = Math.min(cfg.budget, HARD_CAP_USD);
cfg.totalLossLimit = Math.max(cfg.totalLossLimit, HARD_CAP_USD); // % sizing (Dec 2): per-bot loss stop at least $25
const MINT = cfg.contract;
if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(MINT || '')) { console.log('No valid contract address in steady-config.json yet. Not trading.'); process.exit(0); }

const now = () => Date.now();
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const usd = (v, d = 2) => (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(d);
const sgn = v => (v >= 0 ? '+$' : '-$') + Math.abs(v).toFixed(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dayKey = t => new Date(t).toLocaleDateString('en-CA', {timeZone: cfg.timeZone || 'UTC'});

// ---------- state ----------
const fresh = () => ({mode: 'paper', coin: cfg.coinName, mint: MINT, cash: cfg.budget, pos: null, closed: [], hist: [], curve: [[now(), cfg.budget]],
  day: {key: dayKey(now()), pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: now(), runs: 0, tick: 0});
// MB-50 (Dec 3): a memory kill can land in the middle of a save. Saves now go to a temp file that is renamed over the
// state (atomic on the same disk), and the previous good copy is kept as .bak. A damaged state file is never replaced by a
// blank one while a good copy exists: the .bak is loaded instead (and the damaged file kept as .bad for review).
let S, loadNote = null;
try { S = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
catch (e) {
  let bak = null; try { bak = JSON.parse(fs.readFileSync(STATE_FILE + '.bak', 'utf8')); } catch (e2) {}
  if (bak) { S = bak; loadNote = 'State file was damaged (' + String(e.message).slice(0, 60) + '): loaded the last good copy'; try { fs.copyFileSync(STATE_FILE, STATE_FILE + '.bad'); } catch (e3) {} }
  else { S = fresh(); if (fs.existsSync(STATE_FILE)) { loadNote = 'State file was damaged and no good copy exists: started a clean record (wallet check will find any coins held)'; try { fs.copyFileSync(STATE_FILE, STATE_FILE + '.bad'); } catch (e3) {} } }
}
const QUIET = {on: false}; // PP2 shadow runs the buy rules silently
const log = msg => { if (QUIET.on) return; if (S.log[0]?.[1] === msg) { S.log[0][0] = now(); return; } S.log.unshift([now(), msg]); S.log = S.log.slice(0, 300); console.log(new Date().toISOString().slice(11, 19), msg); };
// widen18-open (owner Dec 9 11:03 PM CT "Widen it", answering "Widen the open trades to -18% too"): one time, every trade that
// was open then and whose stop is still a LOSS stop tighter than -18% gets its stop moved down to -18% of its entry.
// Profit locks (a stop at or above the entry) are never touched. Marked p.widened18 so it never runs twice.
try { const p = S.pos; if (p && !p.widened18 && p.entry > 0 && p.at < Date.parse('2026-12-10T05:05:00Z')) {
  const lvl = p.entry * 0.82, old = p.stopFloor;
  if (old > 0 && old < p.entry && old > lvl) { p.stopFloor = lvl; if (p.swStop) p.swStop = {...p.swStop, pct: 18, widenedFrom: p.swStop.pct}; if (p.mom && p.mom.stop > lvl) p.mom.stop = lvl;
    S.log.unshift([Date.now(), 'Stop widened to -18% on the owner\'s request (was ' + ((old / p.entry - 1) * 100).toFixed(1) + '%).']); }
  p.widened18 = Date.now(); } } catch (e) {}

// conf80-v1 (owner Dec 10 12:05 PM CT "Change it. But if the confidence drops that overrules it right?", after "If confidence is 80
// then there shouldn't be a stop out that goes down to 18%. Don't sell it unless confidence drops below 70"): trades bought at
// confidence 80+ (open ones too) get a -25% loss stop, and they sell sooner if confidence stays under 70 for 2 minutes while the
// trade is under its entry. Profit locks and danger exits unchanged. Env CONF80X=off.
const CONF80X = process.env.CONF80X !== 'off', CONF80_STOP = 25, CONF80_EXIT = 70, CONF80_MIN = 2;
try { const p = S.pos; if (CONF80X && p && !p.conf80 && p.entry > 0 && (p.ctx?.conf ?? 0) >= 80) {
  const lvl = p.entry * (1 - CONF80_STOP / 100), old = p.stopFloor; p.conf80 = {v: 'conf80-v1', at: Date.now(), open: true};
  if (p.swStop) p.swStop = {...p.swStop, pct: CONF80_STOP, widenedFrom: p.swStop.pct}; else p.swStop = {v: 'conf80-v1', pct: CONF80_STOP};
  if (old > 0 && old < p.entry && old > lvl) { p.stopFloor = lvl; if (p.mom && p.mom.stop > lvl) p.mom.stop = lvl;
    S.log.unshift([Date.now(), 'Confidence-80 trade: loss stop moved to -25% (was ' + ((old / p.entry - 1) * 100).toFixed(1) + '%); sells sooner if confidence stays under 70 for 2 min while under the entry.']); } } } catch (e) {}

// ---------- market data ----------
async function getJSON(url, opts = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, {...opts, signal: ctl.signal, headers: {accept: 'application/json', ...(opts.body ? {'content-type': 'application/json'} : {})}});
    // Dec 3 9:20 PM (MB-58): the server's Jupiter queue reports its own timing in headers: time waiting in line, time Jupiter took,
    // and how many tries (refusals are retried inside the queue). Kept for the sell-timing breakdown.
    if (r.headers?.get?.('x-queue-wait-ms') != null) globalThis.__jq = {wait: +r.headers.get('x-queue-wait-ms') || 0, up: +r.headers.get('x-upstream-ms') || 0, tries: +r.headers.get('x-tries') || 1, backoff: +r.headers.get('x-backoff-ms') || 0, status: r.status};
    if (!r.ok) { if (r.status === 429 && S?.exitTiming) S.exitTiming.limited = (S.exitTiming.limited || 0) + 1; throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120)); }
    return await r.json();
  } finally { clearTimeout(t); }
}
// MB-48 (Dec 3): on the server every Jupiter call goes through ONE shared priority queue (sells first). Elsewhere: direct.
// prio: 1 emergency exit, 2 sell quote, 3 sell swap build, 4 sell checks, 5 position, 6 adds, 7 buys, 8 info, 9 research.
const jup = (path, prio, opts = {}) => process.env.JUP_QUEUE ? getJSON(process.env.JUP_QUEUE + '?p=' + prio + '&path=' + encodeURIComponent(path), opts) : getJSON(JUP + path, opts);
const market = process.env.MOCK_MARKET ? (await import(process.env.MOCK_MARKET)).default : {
  async prices() {
    // On the always-on server, one shared price feed serves every coin (fewer calls to Jupiter)
    const j = process.env.PRICE_FEED ? await getJSON(process.env.PRICE_FEED + '?ids=' + MINT) : await getJSON(JUP + '/price/v3?ids=' + MINT + ',' + SOL);
    S.priceSrc = j?.[MINT]?.src || 'jupiter'; // Dec 3: 'dexscreener' when the server's backup price was used
    return {coin: num(j?.[MINT]?.usdPrice), sol: num(j?.[SOL]?.usdPrice), at: num(j?.[MINT]?.at) || now()}; // review C: freshness tag
  },
  async info() {
    // On the server, one shared feed serves every coin's info (Dec 3: per-bot calls kept getting "too many requests")
    let r = process.env.INFO_FEED ? await getJSON(process.env.INFO_FEED + '?ids=' + MINT).catch(() => []) : [];
    // Dec 3 3:45 PM CT: when the shared feed had no answer yet, every bot asked Jupiter itself on every step
    // (~70 requests a minute), which kept Jupiter refusing ALL requests, sells included. Now a bot asks Jupiter
    // itself at most once every 10 minutes, and only if the shared feed has nothing for its coin.
    if ((!Array.isArray(r) || !r.length) && (!process.env.INFO_FEED || now() - (globalThis.__infoOwnAt || 0) > 10 * 60e3)) { globalThis.__infoOwnAt = now(); r = await jup('/tokens/v2/search?query=' + MINT, 8); }
    else if ((!Array.isArray(r) || !r.length) && process.env.INFO_FEED) throw new Error('shared coin-info feed has no fresh data yet (keeping the last reading)');
    const t = (Array.isArray(r) ? r : []).find(x => (x.id || x.address) === MINT); // exact contract match only
    if (!t) return null;
    const mc = num(t.mcap ?? t.fdv), up = num(t.usdPrice);
    return {symbol: t.symbol, liq: num(t.liquidity), mcap: mc, supply: mc && up ? mc / up : null, holders: num(t.holderCount), decimals: num(t.decimals),
      mintOff: t.audit?.mintAuthorityDisabled, freezeOff: t.audit?.freezeAuthorityDisabled,
      top10: num(t.audit?.topHoldersPercentage), devPct: num(t.audit?.devBalancePercentage), sus: t.audit?.isSus === true,
      organic: t.organicScoreLabel || null, buy5m: num(t.stats5m?.buyVolume), sell5m: num(t.stats5m?.sellVolume), buy1h: num(t.stats1h?.buyVolume), sell1h: num(t.stats1h?.sellVolume),
      ch1h: num(t.stats1h?.priceChange), ch6h: num(t.stats6h?.priceChange), ch24h: num(t.stats24h?.priceChange), created: Date.parse(t.firstPool?.createdAt || t.createdAt || '') || null,
      dem: demandSnap(t, now())}; // research record only (dem-v1): nothing reads it for trading
  }
};

// ---------- paper trading ----------
const noise = () => 0.001 + Math.random() * 0.004; // 0.1% to 0.5% extra
const impact = (amt, liq) => amt / (Math.max(liq || 0, 1000) / 2 + amt);
const NET_FEE = 0.02;
const BUY_SLIP = () => cfg.buySlippagePct ?? 1; // buys use tighter slippage (default 1%) than sells
const paper = {
  async buy(spendUsd, price, info, solPrice, limit) {
    const worse = impact(spendUsd, info.liq) + noise();
    if (limit && price * (1 + worse) > limit) throw new Error('Fill $' + (price * (1 + worse)).toPrecision(4) + ' would be above the limit $' + limit.toPrecision(4));
    if (worse * 100 > cfg.maxSlippagePct) throw new Error('Swap would cost ' + (worse * 100).toFixed(2) + '% in slippage, over your ' + cfg.maxSlippagePct + '% limit');
    const fill = price * (1 + worse);
    S.cash -= spendUsd + NET_FEE; S.fees += NET_FEE; S.slip += spendUsd * worse / (1 + worse);
    return {cost: spendUsd + NET_FEE, qty: spendUsd / fill, entry: fill};
  },
  async sell(pos, price, info, urgent, solPrice, frac = 1) {
    const gross = pos.qty * frac * price, worse = Math.min(0.9, impact(gross, info?.liq) + noise());
    if (!urgent && worse * 100 > cfg.maxSlippagePct) throw new Error('Sell would cost ' + (worse * 100).toFixed(2) + '% in slippage, waiting');
    const out = Math.max(0, gross * (1 - worse) - NET_FEE);
    S.cash += out; S.fees += NET_FEE; S.slip += gross * worse;
    return {out};
  },
  async balanceUsd() { return S.cash; }
};

// ---------- live trading (only if switched on) ----------
let live = null;
async function setupLive() {
  if (process.env.MOCK_LIVE && process.env.MOCK_MARKET) return (await import(process.env.MOCK_LIVE)).default({getS: () => S, cfg, now}); // tests only: fake chain, no key, no network
  if (cfg.paperOnly) { S.setup = 'This coin is set to fake money only (paperOnly in its config).'; return null; }
  const sw = (process.env.LIVE_TRADING || '').trim().toLowerCase();
  if (sw !== 'on') { S.setup = process.env.BOT_PRIVATE_KEY ? 'Secret phrase found. Live switch is ' + (sw ? '"' + sw + '"' : 'not set') + ', so trading fake money.' : 'No secret phrase set. Trading fake money.'; return null; }
  S.setup = 'Live switch on and secret found.';
  if (!process.env.BOT_PRIVATE_KEY) { log('LIVE_TRADING is on but no BOT_PRIVATE_KEY secret is set. Staying on paper.'); return null; }
  const {Connection, Keypair, PublicKey, VersionedTransaction, SystemProgram, Transaction} = await import('@solana/web3.js');
  const crypto = await import('node:crypto');
  const bs58 = (await import('bs58')).default;
  const raw = process.env.BOT_PRIVATE_KEY.trim();
  // The secret can be a real private key, OR a long passphrase the owner made up. A passphrase is
  // turned into a wallet with scrypt (slow on purpose), so nobody ever has to see or copy a key.
  let kp = null;
  try { kp = raw.startsWith('[') ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))) : (bs58.decode(raw).length === 64 ? Keypair.fromSecretKey(bs58.decode(raw)) : null); } catch (e) {}
  if (!kp) {
    if (raw.length < 24) throw new Error('The STEADY_BOT_KEY passphrase is too short. Use at least 24 characters.');
    kp = Keypair.fromSeed(crypto.scryptSync(raw, 'memebot-steady-wallet-v1', 32, {N: 2 ** 17, r: 8, p: 1, maxmem: 512 * 1024 * 1024}));
  }
  const addr = kp.publicKey.toBase58();
  if (addr.startsWith(MAIN_WALLET.start) && addr.endsWith(MAIN_WALLET.end)) throw new Error('This key looks like your MAIN Phantom wallet. The bot will not use it. Make a new wallet for the bot.');
  // disableRetryOnRateLimit: the library's own instant retries on "too many requests" multiplied the load ~30 bots put on
  // the free servers; our own code retries with backoff and switches servers instead.
  const conn = new Connection(process.env.RPC_URL || 'https://api.mainnet-beta.solana.com', {commitment: 'confirmed', disableRetryOnRateLimit: true});
  // Token-account lookups ("indexed" calls) aren't allowed on some free connections, so they can use a second one.
  const connIdx = process.env.RPC_INDEX_URL || process.env.RPC_URL ? new Connection(process.env.RPC_INDEX_URL || 'https://api.mainnet-beta.solana.com', {commitment: 'confirmed', disableRetryOnRateLimit: true}) : conn;
  // Dec 3 (owner signed up for Helius, free plan): trade-critical calls (test run, send, confirm, transaction lookups) go
  // through Helius first; everyday balance reads stay on the public servers so the free monthly allowance lasts.
  // Free-plan budget (owner never wants to pay): every Helius call is counted; all bots together stop using it at 800,000
  // calls a month (the free plan has 1,000,000) and for 1 min after any "too many requests"; then public servers are used.
  const helius = process.env.HELIUS_URL ? new Connection(process.env.HELIUS_URL, {commitment: 'confirmed', disableRetryOnRateLimit: true}) : null;
  const H_CAP = 800000, monthKey = () => new Date().toISOString().slice(0, 7);
  const heliusOk = () => {
    if (!helius) return false;
    const H = S.helius ||= {month: monthKey(), n: 0, offUntil: 0};
    if (H.month !== monthKey()) Object.assign(H, {month: monthKey(), n: 0});
    if (now() < (H.offUntil || 0)) return false;
    let tot = 0; try { const f = JSON.parse(fs.readFileSync(process.env.STATE_ROOT + '/audit-data/helius.json', 'utf8')); if (f.month === H.month) tot = f.total || 0; } catch (e) {}
    return tot < H_CAP;
  };
  // Per-provider stats (review, Dec 3): calls by method, errors, rate limits and response times, for Helius and the
  // public servers, so improvements can be measured instead of assumed. Counts are OUR count (estimated credits).
  const rpcStat = (prov, method, ms, err) => {
    const R = S.rpcStats ||= {day: new Date().toISOString().slice(0, 10)};
    if (R.day !== new Date().toISOString().slice(0, 10)) { S.rpcStatsPrev = R; S.rpcStats = {day: new Date().toISOString().slice(0, 10)}; return rpcStat(prov, method, ms, err); }
    const P = R[prov] ||= {calls: 0, errors: 0, limited: 0, ms: 0, methods: {}};
    P.calls++; P.ms += ms; P.methods[method] = (P.methods[method] || 0) + 1;
    if (err) { P.errors++; if (/429|Too Many/i.test(err)) P.limited++; }
  };
  const wrapConn = (c, prov) => { for (const fn of ['_rpcRequest']) { const orig = c[fn].bind(c); c[fn] = async (method, ...a) => {
    const t0 = now();
    if (prov === 'helius') { const H = S.helius ||= {month: monthKey(), n: 0, offUntil: 0}; if (H.month !== monthKey()) Object.assign(H, {month: monthKey(), n: 0}); H.n++; }
    try { const r = await orig(method, ...a); rpcStat(prov, method, now() - t0, r?.error ? String(r.error.message || r.error.code) : null); if (prov === 'helius' && r?.error && /429|rate/i.test(String(r.error.message))) S.helius.offUntil = now() + 60e3; return r; }
    catch (e) { rpcStat(prov, method, now() - t0, e.message); if (prov === 'helius' && /429/.test(e.message)) S.helius.offUntil = now() + 60e3; throw e; }
  }; } };
  if (helius) wrapConn(helius, 'helius');
  wrapConn(conn, 'public'); if (connIdx !== conn) wrapConn(connIdx, 'public');
  const pick = () => heliusOk() ? helius : conn;
  const connT = new Proxy({}, {get: (_, k) => { const c = pick(); const v = c[k]; return typeof v === 'function' ? v.bind(c) : v; }});
  let RPC_NAME = 'public Solana server';
  Object.defineProperty(globalThis, '__rpcName', {get: () => heliusOk() ? 'Helius' : 'public Solana server', configurable: true});
  const mintPk = new PublicKey(MINT);
  // Many bots share one wallet and one public Solana connection: reuse a balance reading for 15 s unless a trade just
  // happened (fresh readings are forced around every buy and sell).
  let balAt = 0, balVal = 0;
  const solBalFresh = async () => {
    for (let i = 0; ; i++) {
      try { balVal = (await (i % 2 ? connIdx : conn).getBalance(kp.publicKey)) / 1e9; balAt = now(); return balVal; }
      catch (e) { if (i >= 5) throw e; await sleep(500 * (i + 1) + Math.random() * 500); }
    }
  };
  const solBal = solBalFresh;
  // Shared wallet copy from the server (read once every 30 s for all bots). Used for routine checks only.
  let feedAt = 0, feedVal = null;
  const feed = async () => { if (!process.env.WALLET_FEED) return null; if (now() - feedAt < 5e3) return feedVal; feedAt = now(); try { const j = await getJSON(process.env.WALLET_FEED); feedVal = j?.at && now() - j.at < 75e3 ? j : null; } catch (e) { feedVal = null; } return feedVal; };
  const solBalCached = async () => { if (now() - balAt < 15e3) return balVal; { const f = await feed(); if (f && f.at > balAt && f.at > (S.lastTradeAt || 0) + 15e3) { balVal = f.lamports / 1e9; balAt = f.at; return balVal; } } return solBalFresh(); };
  const tokFromFeed = async () => { const f = await feed(); if (!f || f.at < (S.lastTradeAt || 0) + 15e3) return null; /* never trust a copy taken before this bot's last trade settled */ const t = f.tokens?.[MINT]; return t ? {raw: BigInt(t.raw), dec: t.dec, ui: t.ui} : {raw: 0n, dec: info?.decimals ?? cfg.decimals ?? 6, ui: 0}; };
  // Dec 3: with ~25 bots sharing the public Solana connection this call got "429 too many requests", which blocked whole
  // bots ("Couldn't read the bot wallet") and could slow a sell. Now it retries with backoff and switches connections.
  // Dec 3: read the coin balance straight from the wallet's own coin accounts (one per token program). That is an
  // ordinary lookup every free Solana server allows, unlike the "search all accounts" call that keeps getting refused.
  const ATA_PROG = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const atas = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'].map(p => PublicKey.findProgramAddressSync([kp.publicKey.toBuffer(), new PublicKey(p).toBuffer(), mintPk.toBuffer()], ATA_PROG)[0]);
  const wsolAta = PublicKey.findProgramAddressSync([kp.publicKey.toBuffer(), new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA').toBuffer(), new PublicKey(SOL).toBuffer()], ATA_PROG)[0].toBase58();
  const tokBalAta = async () => {
    let raw = 0n, dec = null;
    await Promise.all(atas.map(async a => { // both token programs at once (was one after the other)
      for (let i = 0; ; i++) {
        // Dec 3: alternate between the two connections so one busy server ("too many requests") can't stall a sell
        try { const v = (await (i % 2 ? connIdx : conn).getTokenAccountBalance(a)).value; raw += BigInt(v.amount); dec = v.decimals; break; }
        catch (e) {
          if (/could not find account|Invalid param: could not find|not found/i.test(e.message)) break; // no account = 0
          if (i >= 7) throw e;
          await sleep(500 * (i + 1) + Math.random() * 500);
        }
      }
    }));
    if (dec == null) dec = cfg.decimals ?? 6;
    return {raw, dec, ui: Number(raw) / 10 ** dec};
  };
  const tokBal = async (expectSome = false) => {
    try { const t = await tokBalAta(); if (t.raw > 0n || !expectSome) return t; } catch (e) {} // zero while holding: double-check the slow way
    let r, err;
    for (let i = 0; i < 8 && !r; i++) {
      try { r = await connIdx.getParsedTokenAccountsByOwner(kp.publicKey, {mint: mintPk}); } // publicnode refuses this call (403), so only the index connection
      catch (e) { err = e; await sleep(400 * (i + 1) + Math.random() * 400); }
    }
    if (!r) throw err;
    let raw = 0n, dec = 6;
    for (const a of r.value) { const u = a.account.data.parsed.info.tokenAmount; raw += BigInt(u.amount); dec = u.decimals; }
    return {raw, dec, ui: Number(raw) / 10 ** dec};
  };
  // Dec 3 (owner: "make sure that doesn't happen again"): read what THIS swap moved straight from its own transaction:
  // the wallet's SOL change (fees included) and its coin change. Other bots trading the same wallet at the same moment
  // can't skew it, unlike before/after balance readings. Returns null if the transaction can't be read.
  async function txAmounts(sig) {
    for (let i = 0; i < 8; i++) {
      try {
        const tx = await (i % 2 ? connIdx : connT).getTransaction(sig, {maxSupportedTransactionVersion: 0, commitment: 'confirmed'});
        if (tx?.meta) {
          const keys = tx.transaction.message.staticAccountKeys || tx.transaction.message.accountKeys || [];
          const wi = keys.findIndex(k => (k.toBase58 ? k.toBase58() : String(k)) === addr);
          if (wi < 0) return null;
          const sum = arr => (arr || []).filter(b => b.owner === addr && b.mint === MINT).reduce((t, b) => t + Number(b.uiTokenAmount.uiAmount || 0), 0);
          // MB-61: a buy that opens a new coin account also pays its rent deposit (~0.00204 SOL, refundable when the account
          // is closed). That deposit is not part of the trade cost: measure it exactly (the new account's lamports) and keep it apart.
          const mine = arr => (arr || []).filter(b => b.owner === addr && b.mint === MINT);
          let rentLamports = 0;
          for (const b of mine(tx.meta.postTokenBalances)) if (!mine(tx.meta.preTokenBalances).some(x => x.accountIndex === b.accountIndex) && (tx.meta.preBalances[b.accountIndex] || 0) === 0) rentLamports += tx.meta.postBalances[b.accountIndex] || 0;
          // and the reverse: a sale that closes the coin account gets the deposit back; that refund is not sale proceeds either
          for (const b of mine(tx.meta.preTokenBalances)) if ((tx.meta.postBalances[b.accountIndex] || 0) === 0 && (tx.meta.preBalances[b.accountIndex] || 0) > 0) rentLamports -= tx.meta.preBalances[b.accountIndex];
          if (Math.abs(rentLamports) > 5e6) rentLamports = 0; // sanity: rent is ~2.04M lamports; anything bigger is not a plain deposit
          const lam = tx.meta.postBalances[wi] - tx.meta.preBalances[wi];
          return {sol: (lam + rentLamports) / 1e9, solWithRent: lam / 1e9, rentSol: rentLamports / 1e9, tok: sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances), feeLamports: wi === 0 ? tx.meta.fee : 0, lamports: lam};
        }
      } catch (e) {}
      await sleep(800 * (i + 1));
    }
    return null;
  }
  // Review (Dec 3): every failure is tagged with the step it happened in (Jupiter quote / Jupiter swap build / pre-sign
  // check / test run / lock / send / confirm) and whether a rate limit was involved, so delays can be pinned on the
  // right service (Jupiter vs Solana/Helius).
  async function swap(...a) {
    try { return await swapInner(...a); }
    catch (e) { e.stage = e.stage || swapTiming?.stage || 'unknown'; e.rateLimited = /429|Too Many/i.test(e.message); e.provider = swapTiming?.provider || null; throw e; }
  }
  async function swapInner(inputMint, outputMint, amountRaw, check, slipPct = cfg.maxSlippagePct) {
    const T = swapTiming || (swapTiming = {kind: swapKind, trigger: now()});
    T.stage = 'jupiter_quote'; T.provider = globalThis.__rpcName;
    // Protective sells retry a rate-limited quote quickly (3 tries) instead of waiting for the next check.
    const getQ = () => jup(`/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${Math.round(slipPct * 100)}&restrictIntermediateTokens=true`, swapKind === 'sell' ? (swapUrgent ? 1 : 2) : swapKind === 'add' ? 6 : 7);
    T.quoteAsk = now(); globalThis.__jq = null; // time from the trigger to asking for the quote (bot-side scheduling)
    let q; for (let i = 0; ; i++) { try { q = await getQ(); break; } catch (e) { if (swapKind !== 'sell' || i >= 2 || !/HTTP 429/.test(e.message)) throw e; await new Promise(r => setTimeout(r, 400 * (i + 1))); } }
    T.quote = now(); T.quoteQ = globalThis.__jq ? {...globalThis.__jq} : null; T.quoteOut = q.outAmount; T.quoteIn = q.inAmount; T.impactPct = Number(q.priceImpactPct) || 0;
    T.stage = 'price_check';
    check(q); // throws if the price is too far off what we expect
    T.stage = 'jupiter_swap';
    // MB-58 (Dec 3 PQC sell): a sell swap build refused with 429 is retried right away (3 tries, 0.4 s / 0.8 s apart),
    // so a protective sale no longer waits for the next 5-s check. The quote age check below still applies.
    const buildSwap = () => jup('/swap/v1/swap', swapKind === 'sell' ? (swapUrgent ? 1 : 3) : swapKind === 'add' ? 6 : 7, {method: 'POST', body: JSON.stringify({quoteResponse: q, userPublicKey: addr, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: {priorityLevelWithMaxLamports: {maxLamports: 300000, priorityLevel: 'high'}}})});
    T.buildAsk = now(); globalThis.__jq = null;
    let s; for (let i = 0; ; i++) { try { s = await buildSwap(); break; } catch (e) { if (swapKind !== 'sell' || i >= 2 || !/HTTP 429/.test(e.message)) throw e; T.buildRetries = (T.buildRetries || 0) + 1; await new Promise(r => setTimeout(r, 400 * (i + 1))); } }
    T.built = now(); T.buildQ = globalThis.__jq ? {...globalThis.__jq} : null;
    // MB-48: a quote that went stale while waiting in the queue is never signed. A buy/add is simply skipped (the next
    // check re-quotes); a sell starts over with a fresh quote (at most twice).
    if (T.built - T.quote > 25e3) {
      if (swapKind === 'sell' && (T.requotes || 0) < 2) { T.requotes = (T.requotes || 0) + 1; return swapInner(inputMint, outputMint, amountRaw, check, slipPct); }
      const err = new Error('Not signed: the quote was ' + Math.round((T.built - T.quote) / 1000) + ' s old by the time the swap was built'); err.refused = true; throw err;
    }
    const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, 'base64'));
    // Review (Dec 3): check what Jupiter built before signing: only known programs, our wallet pays, the quote is for
    // exactly what we asked, the priority fee is within the cap, and no plain SOL transfer goes to anyone else.
    T.stage = 'pre_sign_check';
    { const bad = checkTx(tx, q, inputMint, outputMint, amountRaw); if (bad) { const err = new Error('Not signed: ' + bad); err.refused = true; throw err; } }
    // Free test run before signing. Review (Dec 3): "would fail" and "couldn't run the test" are different results and
    // both are recorded. A buy waits when the test can't run; a protective sell still goes out (blocking a stop on a busy
    // server is the bigger risk), marked "test run unavailable".
    T.stage = 'simulation';
    try { const sim = await connT.simulateTransaction(tx, {sigVerify: false, replaceRecentBlockhash: false, commitment: 'processed'});
      if (sim?.value?.err) { T.sim = 'would_fail'; const err = new Error('Not sent: a free test run says it would fail (' + JSON.stringify(sim.value.err).slice(0, 120) + ')'); err.refused = true; err.simFail = true; throw err; }
      T.sim = 'passed'; }
    catch (e) {
      if (e.simFail) throw e;
      T.sim = 'unavailable: ' + String(e.message).slice(0, 60);
      if (swapKind !== 'sell') { const err = new Error('Not sent: the free test run could not run (' + String(e.message).slice(0, 60) + '); the buy waits'); err.refused = true; throw err; }
    }
    tx.sign([kp]);
    const sig = bs58.encode(tx.signatures[0]);
    // Review A2 (Dec 3): only the server copy that holds the trading lock may send. Checked right before every send.
    const lease = leaseProblem(swapKind); if (lease) { const err = new Error('Not sent: ' + lease); err.refused = true; throw err; }
    { const f = await fenceProblem(swapKind); if (f) { const err = new Error('Not sent: ' + f); err.refused = true; throw err; } } // ownership fencing at the signing boundary
    // Review A3 (Dec 3): remember the transaction BEFORE sending it, so its outcome is tracked by signature even across
    // a restart, and nothing else is sent for this coin until that outcome is known.
    S.pendingTx = {sig, kind: swapKind, why: swapWhy, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: s.lastValidBlockHeight, sentAt: now()};
    save();
    T.sent = now(); T.stage = 'send'; S.lastTradeAt = now();
    // The SAME signed transaction goes to Helius and the public server (same signature, so it can only land once).
    // If both refuse it, it stays "pending" and is resolved by its signature and blockhash expiry, never re-sent as a
    // new transaction while it might still land (review: no duplicates when switching providers).
    const raw = tx.serialize(), first = helius && heliusOk() ? helius : conn, second = first === conn ? helius : conn;
    let sentOk = false, sendErr = null;
    try { await first.sendRawTransaction(raw, {maxRetries: 3}); sentOk = true; T.sentVia = first === helius ? 'Helius' : 'public'; } catch (e) { sendErr = e; }
    if (second) second.sendRawTransaction(raw, {maxRetries: 0}).then(() => { if (!sentOk) { sentOk = true; T.sentVia = second === helius ? 'Helius (backup)' : 'public (backup)'; } }).catch(() => {});
    if (!sentOk && second) { await sleep(1500); }
    if (!sentOk && sendErr && /preflight|simulation failed|Blockhash not found|insufficient/i.test(sendErr.message)) { S.pendingTx = null; sendErr.refused = true; throw sendErr; } // the node rejected it outright: it can never land
    if (!sentOk) { const st = await connT.getSignatureStatuses([sig], {searchTransactionHistory: true}).catch(() => null); if (!st?.value?.[0]) { const err = sendErr || new Error('send failed'); err.unconfirmed = sig; err.message = 'Send was refused (' + String(err.message).slice(0, 80) + '). Tracking it by signature until its blockhash expires; nothing new is sent meanwhile'; throw err; } }
    T.stage = 'confirm';
    log('Sent swap ' + sig);
    let c = null;
    try { c = await connT.confirmTransaction({signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: s.lastValidBlockHeight}, 'confirmed'); }
    catch (e) {
      // "expired" or a timeout does NOT mean it failed: look the transaction up directly for up to ~40 s
      for (let i = 0; i < 20 && !c; i++) {
        await new Promise(r => setTimeout(r, 2000));
        try { const st = (await connT.getSignatureStatuses([sig], {searchTransactionHistory: true})).value[0]; if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) c = {value: {err: st.err}}; } catch (e2) {}
      }
      if (!c) { const err = new Error('Swap not confirmed yet (' + e.message + '). Its outcome is tracked; nothing else is sent until it is known'); err.unconfirmed = sig; throw err; }
      log('Swap ' + sig.slice(0, 8) + ' landed after a slow confirmation');
    }
    T.confirmed = now();
    S.lastSwapTiming = {breakdown: {schedMs: T.quoteAsk ? T.quoteAsk - T.trigger : null, quoteQueueMs: T.quoteQ?.wait ?? null, quoteJupMs: T.quoteQ?.up ?? null, quoteTries: T.quoteQ?.tries ?? null, quoteBackoffMs: T.quoteQ?.backoff ?? null, quoteTotalMs: T.quoteAsk ? T.quote - T.quoteAsk : null, checkMs: T.buildAsk ? T.buildAsk - T.quote : null, buildQueueMs: T.buildQ?.wait ?? null, buildJupMs: T.buildQ?.up ?? null, buildTries: T.buildQ?.tries ?? null, buildRetries: T.buildRetries || 0, buildTotalMs: T.buildAsk ? T.built - T.buildAsk : null}, kind: T.kind, at: T.trigger, sim: T.sim || null, sentVia: T.sentVia || null, quoteIn: T.quoteIn, decisionPrice: T.decisionPrice ?? null, priceSrc: T.priceSrc ?? null, triggerToQuoteMs: T.quote - T.trigger, quoteToSendMs: T.sent - T.quote, sendToConfirmMs: T.confirmed - T.sent, totalMs: T.confirmed - T.trigger, rpc: globalThis.__rpcName, rateLimited: S.exitTiming?.limited || 0, balSrc: T.balSrc || null, quotedOut: q.outAmount, minOut: q.otherAmountThreshold, priceImpactPct: Number(q.priceImpactPct) || null};
    if (c.value.err) { S.pendingTx = null; const err = new Error('Swap failed on chain (no money moved except the network fee): ' + JSON.stringify(c.value.err)); err.onchain = true; throw err; }
    return sig; // success: S.pendingTx is cleared by the caller once the trade is booked from the transaction
  }
  let swapKind = null, swapWhy = null, swapTiming = null, swapUrgent = false;
  const OK_PROGRAMS = new Set(['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', 'ComputeBudget111111111111111111111111111111', '11111111111111111111111111111111',
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr']);
  function checkTx(tx, q, inMint, outMint, amountRaw) {
    const m = tx.message, keys = m.staticAccountKeys.map(k => k.toBase58());
    if (keys[0] !== addr) return 'the fee payer is not the bot wallet';
    if (q.inputMint !== inMint || q.outputMint !== outMint || String(q.inAmount) !== String(amountRaw)) return 'the quote does not match the requested swap';
    let cuPrice = 0, cuLimit = 1400000;
    for (const ix of m.compiledInstructions) {
      const prog = keys[ix.programIdIndex]; // programs can't come from lookup tables, so this list is complete
      if (!OK_PROGRAMS.has(prog)) return 'unknown program ' + prog.slice(0, 8) + '…';
      const d = Buffer.from(ix.data);
      if (prog === 'ComputeBudget111111111111111111111111111111') { if (d[0] === 3) cuPrice = Number(d.readBigUInt64LE(1)); if (d[0] === 2) cuLimit = d.readUInt32LE(1); }
      if (prog === '11111111111111111111111111111111' && d.length >= 12 && d.readUInt32LE(0) === 2) { // plain SOL transfer: only into our own wrapped-SOL account
        const to = ix.accountKeyIndexes[1] < keys.length ? keys[ix.accountKeyIndexes[1]] : null;
        if (to && to !== addr && to !== wsolAta) return 'a SOL transfer to an unknown account ' + to.slice(0, 8) + '…';
      }
    }
    const feeLamports = Math.ceil(cuPrice * cuLimit / 1e6);
    if (feeLamports > 400000) return 'priority fee ' + feeLamports + ' lamports is over the cap';
    return null;
  }
  // Review A3: what happened to a transaction we sent? Uses only its signature and blockhash, never a balance reading.
  async function resolveTx(pt) {
    const st = (await connT.getSignatureStatuses([pt.sig], {searchTransactionHistory: true})).value[0];
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
      if (st.err) return {state: 'failed'};
      const a = await txAmounts(pt.sig);
      return a ? {state: 'landed', amounts: a} : {state: 'unknown', why: 'landed, amounts not readable yet'};
    }
    if (st) return {state: 'unknown', why: 'seen, not confirmed yet'};
    const h = await connT.getBlockHeight('confirmed');
    if (pt.lastValidBlockHeight && h > pt.lastValidBlockHeight + 30) return {state: 'expired'};
    if (!pt.lastValidBlockHeight && now() - pt.sentAt > 5 * 60e3) return {state: 'expired'};
    return {state: 'unknown', why: 'not found yet, still valid'};
  }
  // Job 1c (owner, Dec 4): Jupiter limit take-profit. Jupiter builds the deposit and cancel transactions; they are checked
  // like a swap before signing (our wallet pays, it is the only signer, no plain SOL sent to anyone else, priority fee
  // capped) and only the server copy holding the trading lock may sign. Needs the free JUP_API_KEY in the Render settings.
  const ltpSignTx = async (b64, kind, ctx = {}) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
    const m = tx.message, keys = m.staticAccountKeys.map(k => k.toBase58());
    if (keys[0] !== addr) throw new Error('Not signed: the fee payer of the Jupiter ' + kind + ' is not the bot wallet');
    // ltp-cosign-v1 (owner Dec 5): Jupiter's limit orders need 3 signers (bot, Jupiter vault, Jupiter order signer). With
    // LTP_COSIGN on, the bot signs ONLY its own slot after ltpCheck proves the transaction can only move exactly the order
    // amount of this coin (deposit) or nothing of ours (cancel), plus capped fee and account deposits. Jupiter adds the rest.
    let cosign = false;
    if (LTP_COSIGN && m.header.numRequiredSignatures > 1) {
      const c = ltpCheck({keys, nSig: m.header.numRequiredSignatures, luts: (m.addressTableLookups || []).length, ix: m.compiledInstructions.map(ix => ({prog: keys[ix.programIdIndex], acc: ix.accountKeyIndexes.map(i => keys[i] ?? 'lut#' + i), data: Buffer.from(ix.data)}))}, addr, {kind: ctx.kind || 'deposit', mint: ctx.mint ?? null, raw: ctx.raw ?? null});
      decide('ltp_cosign', {kind: ctx.kind, ok: c.ok, why: c.why || null, rent: c.rent ?? null, closes: c.closes ?? null, fee: c.fee ?? null, signers: keys.slice(0, m.header.numRequiredSignatures)});
      if (!c.ok) throw new Error('Not signed: the Jupiter ' + kind + ' failed the safety check (' + c.why + ')');
      cosign = true; log('Jupiter ' + (ctx.kind || kind) + ' passed the safety check: signing only the bot slot (account deposits ' + (c.rent / 1e9).toFixed(4) + ' SOL, fee ' + c.fee + ' lamports' + (c.closes?.length ? '; closes ' + c.closes.map(x => x[0].slice(0, 8) + ' -> rent to ' + x[2]).join(', ') : '; closes no account') + ').');
    }
    if (!cosign && m.header.numRequiredSignatures !== 1) { // record who the other signers are and which programs it calls (facts for the owner's decision); still refused
      const progs = [...new Set(m.compiledInstructions.map(ix => keys[ix.programIdIndex]))];
      const pre = tx.signatures.slice(1).map(sg => sg.some(b => b !== 0) ? 'pre-signed' : 'blank');
      decide('ltp_signers', {kind, n: m.header.numRequiredSignatures, signers: keys.slice(0, m.header.numRequiredSignatures), pre, progs});
      log('Jupiter ' + kind + ' signers: ' + keys.slice(1, m.header.numRequiredSignatures).map((x, i) => x.slice(0, 8) + '… (' + pre[i] + ')').join(', ') + '; programs ' + progs.map(x => x.slice(0, 8) + '…').join(', '));
      throw new Error('Not signed: the Jupiter ' + kind + ' wants ' + m.header.numRequiredSignatures + ' signers');
    }
    let cuPrice = 0, cuLimit = 1400000;
    for (const ix of m.compiledInstructions) {
      const prog = keys[ix.programIdIndex], d = Buffer.from(ix.data);
      if (prog === 'ComputeBudget111111111111111111111111111111') { if (d[0] === 3) cuPrice = Number(d.readBigUInt64LE(1)); if (d[0] === 2) cuLimit = d.readUInt32LE(1); }
      if (prog === '11111111111111111111111111111111' && d.length >= 12 && d.readUInt32LE(0) === 2) {
        const to = ix.accountKeyIndexes[1] < keys.length ? keys[ix.accountKeyIndexes[1]] : null;
        const lam = Number(d.readBigUInt64LE(4)); // a small account deposit (rent, at most 0.003 SOL) for the vault is allowed
        if (to && to !== addr && to !== wsolAta && lam > 3e6) throw new Error('Not signed: the Jupiter ' + kind + ' sends ' + (lam / 1e9).toFixed(4) + ' SOL to an unknown account ' + to.slice(0, 8) + '…');
      }
    }
    if (Math.ceil(cuPrice * cuLimit / 1e6) > 400000) throw new Error('Not signed: the Jupiter ' + kind + ' priority fee is over the cap');
    const lease = leaseProblem('sell'); if (lease) throw new Error('Not signed: ' + lease);
    { const f = await fenceProblem('sell'); if (f) throw new Error('Not signed: ' + f); }
    tx.sign([kp]); S.lastTradeAt = now();
    return Buffer.from(tx.serialize()).toString('base64');
  };
  // ltp-probe: describe a Jupiter transaction (signers, programs, every instruction's accounts) WITHOUT signing it.
  const ltpDescribe = b64 => {
    const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64')), m = tx.message, keys = m.staticAccountKeys.map(k => k.toBase58());
    const nSig = m.header.numRequiredSignatures, lut = (m.addressTableLookups || []).map(l => l.accountKey.toBase58());
    return {nSig, signers: keys.slice(0, nSig), presigned: tx.signatures.map(sg => sg.some(b => b !== 0)), wallet: addr, lookupTables: lut,
      ix: m.compiledInstructions.map(ix => ({prog: keys[ix.programIdIndex], acc: ix.accountKeyIndexes.map(i => i < keys.length ? keys[i] : 'lut#' + i), data: Buffer.from(ix.data).toString('hex').slice(0, 80)}))};
  };
  const edKey = crypto.createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.slice(0, 32))]), format: 'der', type: 'pkcs8'});
  const ltp = process.env.JUP_API_KEY ? ltpClient({apiKey: process.env.JUP_API_KEY.trim(), wallet: addr, base: process.env.JUP_TRIGGER_API || undefined, log,
    signMessage: async u8 => new Uint8Array(crypto.sign(null, Buffer.from(u8), edKey)), signTx: b64 => ltpSignTx(b64, 'limit order')}) : null;
  return {
    addr,
    ltp,
    ltpDescribe,
    resolveTx,
    setSwapLabel(kind, why, price) { swapKind = kind; swapWhy = why; swapUrgent = false; swapTiming = {kind, trigger: now(), decisionPrice: price ?? null, priceSrc: S.priceSrc || null}; },
    async buy(spendUsd, price, info, solPrice, limit) {
      // Dec 3: STANK's buy was skipped 8 times on "too many requests" reading balances. The SOL balance can be a reading
      // from the last 15 s, and the coin balance before/after is optional: if it can't be read, the quote fills in.
      const sol0 = await solBalFresh(); // fresh: other bots share this wallet (a cached reading made TERMINUS look like a $33.86 buy)
      let tok0 = null; try { tok0 = await tokBal(); } catch (e) {}
      let quotedQty = null;
      const lamports = Math.floor(spendUsd / solPrice * 1e9);
      if (sol0 - lamports / 1e9 < cfg.solReserve) throw new Error('Not enough SOL in the bot wallet (has ' + sol0.toFixed(4) + ' SOL)');
      const dec = info.decimals ?? tok0?.dec ?? cfg.decimals;
      if (dec == null) throw new Error('Coin decimals unknown yet, will try again');
      const sig = await swap(SOL, MINT, lamports, q => {
        const got = Number(q.outAmount) / 10 ** dec, implied = spendUsd / got; quotedQty = got;
        const worse = implied / price - 1;
        if (worse * 100 > cfg.maxPriceImpactPct) throw new Error('Quote is ' + (worse * 100).toFixed(2) + '% worse than the market price, over your ' + cfg.maxPriceImpactPct + '% limit. Skipped.');
        if (S.momBuy) { // owner (Dec 4 1:28 PM CT): momentum buys only when the expected round-trip cost stays under 2%
          const imp = Math.max(0, worse * 100, (Number(q.priceImpactPct) || 0) * 100), feePct = MOM_FEE_USD / spendUsd * 100, rt = 2 * imp + feePct;
          const rec = {quoteVsMarketPct: +(worse * 100).toFixed(3), jupImpactPct: +((Number(q.priceImpactPct) || 0) * 100).toFixed(3), feePct: +feePct.toFixed(3), roundTripPct: +rt.toFixed(3), spendUsd, ok: rt <= MOM_MAX_RT_PCT};
          S.momCost = rec; decide('mom_cost', rec);
          if (rt > MOM_MAX_RT_PCT) throw new Error('Momentum buy skipped: expected round-trip cost ' + rt.toFixed(2) + '% (quote ' + (worse * 100).toFixed(2) + '% over market, Jupiter impact ' + rec.jupImpactPct.toFixed(2) + '%, fees ' + feePct.toFixed(2) + '%) is over ' + MOM_MAX_RT_PCT + '%');
        }
        // limit price: even the WORST fill the swap allows (quote minus slippage) must be at or under the limit
        const worst = spendUsd / (Number(q.otherAmountThreshold) / 10 ** dec);
        if (limit && worst > limit) throw new Error('Worst possible fill $' + worst.toPrecision(4) + ' is above the limit $' + limit.toPrecision(4) + '. Skipped.');
      }, BUY_SLIP());
      balAt = 0; // other bots must re-read SOL after this trade
      // Review B (MB-04): a buy is booked only from its own transaction. If that can't be read yet, it stays pending and is
      // booked later from the chain; a quote is never used as the record.
      const tx = await txAmounts(sig);
      if (!(tx && tx.sol < 0 && tx.tok > 0)) { const err = new Error('Buy landed; waiting to read its transaction before recording it'); err.pending = true; throw err; }
      const cost = -tx.sol * solPrice, qty = tx.tok, how = 'from the transaction';
      if (Math.abs(cost / spendUsd - 1) > 0.2) log('ALERT: buy cost ' + usd(cost) + ' is 20%+ off the intended ' + usd(spendUsd) + ' (recorded as the chain says).');
      if (!(qty > 0)) throw new Error('Swap confirmed but no coins arrived. Check ' + sig);
      log('Buy recorded ' + how + ': ' + usd(cost) + ' for ' + qty.toPrecision(6) + ' ' + cfg.coinName);
      if (tx.rentSol > 0) log('Coin account deposit ' + tx.rentSol.toFixed(6) + ' SOL (' + usd(tx.rentSol * solPrice) + ', refundable) kept out of the trade cost');
      return {cost, qty, entry: cost / qty, sig, feeLamports: tx.feeLamports, rentSol: tx.rentSol || 0, rentUsd: (tx.rentSol || 0) * solPrice};
    },
    async sell(pos, price, info, urgent, solPrice, frac = 1) {
      // Dec 3: LEAN hit its +50% take profit but the sell failed twice on "too many requests" while reading balances.
      // A busy Solana server must never block a sell: fall back to the amount recorded at the buy.
      // MB-58 (Dec 3 10:05 PM FLOAT stop: 2.1 s from trigger to quote): a SOL balance was read here and never used. Removed:
      // a protective sell now goes straight to the coin balance and the quote.
      // MB-58 part 2 (Dec 4, POPCAT stop 11:57 PM: still 2.0 s from trigger to quote). The time was the coin-balance read
      // itself (two coin accounts read one after the other on the public RPC). Now the shared wallet feed is used first
      // (under 75 s old and taken after this bot's last trade settled, so only this bot's own trades could have changed
      // it); the RPC read is the fallback. A too-high amount is refused by the chain and the existing step-down handles it.
      let tok = await tokFromFeed().catch(() => null); if (tok && !(tok.raw > 0n)) tok = null;
      if (tok && swapTiming) swapTiming.balSrc = 'wallet feed';
      if (!tok) try { tok = await tokBal(pos.qty > 0); if (swapTiming) swapTiming.balSrc = 'rpc'; }
      catch (e) {
        // Dec 3: STANK's stop-loss sell failed for minutes: Solana servers wouldn't give the balance, and the recorded
        // amount was 0.08% more than the wallet really held (coin-side fee), so every sell was refused "insufficient funds".
        // Now ask Jupiter for the balance first (a different service), and if that fails too, sell a bit under the record,
        // stepping lower after each refusal.
        const dec = info?.decimals ?? cfg.decimals;
        try {
          const j = await jup('/ultra/v1/balances/' + kp.publicKey.toBase58(), 2);
          const b = j?.[MINT];
          if (b && b.amount != null) { tok = {raw: BigInt(b.amount), dec: dec ?? 6, ui: Number(b.uiAmount)}; log('Coin balance read from Jupiter (Solana server busy): ' + tok.ui);
            // Dec 4 (STANK repeat check): Jupiter's balance can lag the chain. If the last sell was refused for selling more
            // than the wallet holds, step this reading down the same way as the recorded-amount fallback.
            if (S.sellShrink > 0) { const f = [0.995, 0.98, 0.95, 0.9][Math.min(3, S.sellShrink - 1)]; tok = {raw: tok.raw * BigInt(Math.round(f * 1e6)) / 1000000n, dec: tok.dec, ui: tok.ui * f}; log('Last sell was refused as too large: selling ' + (f * 100).toFixed(1) + '% of the Jupiter reading'); } }
          else if (j && typeof j === 'object' && j.SOL) { tok = {raw: 0n, dec: dec ?? 6, ui: 0}; }
        } catch (e2) {}
        if (!tok) {
          // Owner (Dec 3): after 2 paid failures, never sell a guessed amount again: only a real balance reading.
          if ((S.exitPending?.fails || 0) >= 2) throw new Error('Coin balance unreadable right now; not paying for another blind sell attempt (' + e.message.slice(0, 60) + ')');
          if (!(pos.qty > 0) || dec == null) throw e;
          const f = [0.995, 0.98, 0.95, 0.9][Math.min(3, S.sellShrink || 0)];
          tok = {raw: BigInt(Math.floor(pos.qty * 10 ** dec * f)), dec, ui: pos.qty * f};
          log('Couldn\'t read the coin balance (busy Solana server), selling ' + (f * 100).toFixed(1) + '% of the amount recorded at the buy');
        }
      }
      if (tok.raw === 0n) {
        // Review B (MB-05): never book a $0 sale from one zero reading. Ask Jupiter too; if both say zero, the trade is
        // held as "unresolved" for reconciliation instead of being closed.
        let j = null; try { j = await this.jupBal(); } catch (e) {}
        if (j && j.raw > 0n) tok = j; else { const err = new Error('Wallet shows no ' + cfg.coinName + ' (Solana' + (j ? ' and Jupiter' : '') + '). Holding the trade as unresolved for reconciliation'); err.missing = !!j; throw err; }
      }
      if (frac >= 1 && pos.qty > 0 && Math.abs(tok.ui / pos.qty - 1) > 0.001) { log('Wallet really holds ' + tok.ui + ' ' + cfg.coinName + ' (record said ' + pos.qty + '): selling the real amount.'); pos.qty = tok.ui; }
      let quoted = null; swapUrgent = !!urgent; // MB-48: an urgent (stop/rug) sell goes to the front of the Jupiter queue
      const amt = frac >= 1 ? tok.raw : tok.raw * BigInt(Math.round(frac * 1e6)) / 1000000n, amtUi = Number(amt) / 10 ** tok.dec;
      const sig = await swap(MINT, SOL, amt.toString(), q => {
        quoted = Number(q.outAmount) / 1e9 * solPrice;
        const gotUsd = Number(q.outAmount) / 1e9 * solPrice, worse = 1 - gotUsd / (amtUi * price);
        if (!urgent && worse * 100 > cfg.maxPriceImpactPct) throw new Error('Sell quote is ' + (worse * 100).toFixed(2) + '% under market, waiting for a better one');
      });
      balAt = 0;
      const tx = await txAmounts(sig);
      if (!(tx && tx.sol > 0)) { const err = new Error('Sell landed; waiting to read its transaction before recording it'); err.pending = true; throw err; }
      return {out: tx.sol * solPrice, sig, soldQty: -tx.tok, feeLamports: tx.feeLamports}; // straight from this swap's own transaction (MB-06: real amount sold)
    },
    async balanceUsd(solPrice) { return Math.max(0, (await solBalCached()) - cfg.solReserve - 0.002) * solPrice; }, // small margin under the fee reserve
    tokBal,
    // Owner (Dec 3): free check before paying for another sell attempt: a real balance reading plus a sell quote.
    async sellCheck() {
      let t = null; try { t = await tokBal(true); } catch (e) { try { t = await this.jupBal(); } catch (e2) {} }
      if (!t) return {ok: false, why: 'balance unreadable'};
      if (t.raw === 0n) return {ok: true, why: 'wallet holds none'};
      const q = await jup(`/swap/v1/quote?inputMint=${MINT}&outputMint=${SOL}&amount=${t.raw}&slippageBps=${Math.round(cfg.maxSlippagePct * 100)}&restrictIntermediateTokens=true`, 4).catch(() => null);
      return Number(q?.outAmount) > 0 ? {ok: true, why: 'balance ' + t.ui + ', quote OK'} : {ok: false, why: 'no sell quote'};
    },
    // Owner (Dec 3, 2:10 PM CT: "make sure the bot can make purchases and sells"): a readiness check that runs the
    // whole swap path EXCEPT signing and sending: balance read, Jupiter quote, Jupiter swap build, our pre-sign check,
    // Solana's free test run, and the trading lock. Nothing is signed, so nothing can be sent or spent.
    async dryRun(kind, solPrice) {
      const R = {kind, at: now(), ok: false, stage: 'balance'};
      try {
        let inM, outM, amt;
        if (kind === 'sell') {
          let t = await tokFromFeed().catch(() => null); if (!t || t.raw === 0n) t = await tokBal().catch(() => null); if (!t) t = await this.jupBal().catch(() => null);
          if (!t || t.raw === 0n) { R.why = t ? 'wallet shows none of this coin' : 'coin balance unreadable'; return R; }
          inM = MINT; outM = SOL; amt = t.raw.toString(); R.qty = t.ui;
        } else { inM = SOL; outM = MINT; amt = String(Math.floor(3 / solPrice * 1e9)); R.usd = 3; }
        R.stage = 'jupiter_quote';
        const q = await jup(`/swap/v1/quote?inputMint=${inM}&outputMint=${outM}&amount=${amt}&slippageBps=${Math.round(cfg.maxSlippagePct * 100)}&restrictIntermediateTokens=true`, 9);
        R.impactPct = Number(q.priceImpactPct) || 0; if (kind === 'sell') R.quoteUsd = Number(q.outAmount) / 1e9 * solPrice;
        R.stage = 'jupiter_swap';
        const sw = await jup('/swap/v1/swap', 9, {method: 'POST', body: JSON.stringify({quoteResponse: q, userPublicKey: addr, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: {priorityLevelWithMaxLamports: {maxLamports: 300000, priorityLevel: 'high'}}})});
        const tx = VersionedTransaction.deserialize(Buffer.from(sw.swapTransaction, 'base64'));
        R.stage = 'pre_sign_check'; const bad = checkTx(tx, q, inM, outM, amt); if (bad) { R.why = bad; return R; }
        R.stage = 'simulation';
        const sim = await connT.simulateTransaction(tx, {sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed'});
        if (sim?.value?.err) { R.why = 'test run says it would fail: ' + JSON.stringify(sim.value.err).slice(0, 100); return R; }
        R.stage = 'lock'; const lp = leaseProblem(kind); if (lp) { R.why = lp; return R; }
        R.ok = true; R.stage = 'ready'; return R;
      } catch (e) { R.why = String(e.message).slice(0, 120); R.rateLimited = /429|Too Many/i.test(e.message); return R; }
    },
    // Dec 3: the coin balance from Jupiter (a different service than the busy Solana servers). null if unknown.
    tokFromFeed,
    async jupBal() {
      const j = await jup('/ultra/v1/balances/' + kp.publicKey.toBase58(), 4);
      const b = j?.[MINT], dec = info?.decimals ?? cfg.decimals ?? 6;
      if (b && b.amount != null) return {raw: BigInt(b.amount), dec, ui: Number(b.uiAmount)};
      if (j && typeof j === 'object' && j.SOL) return {raw: 0n, dec, ui: 0};
      return null;
    },
    // Whole wallet value: all SOL plus every token it holds, priced by Jupiter. One snapshot, so it never double counts.
    async walletTotal(solPrice) {
      const f = await feed();
      if (f) { const held = {}; for (const [m, t] of Object.entries(f.tokens || {})) if (t.ui > 0) held[m] = t.ui; let usdTotal = f.lamports / 1e9 * solPrice; const mints = Object.keys(held);
        if (mints.length) { const j = await jup('/price/v3?ids=' + mints.join(','), 8); for (const m of mints) usdTotal += held[m] * (num(j?.[m]?.usdPrice) || 0); } return usdTotal; }
      let usdTotal = (await conn.getBalance(kp.publicKey)) / 1e9 * solPrice;
      const held = {};
      for (const prog of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
        try {
          const r = await connIdx.getParsedTokenAccountsByOwner(kp.publicKey, {programId: new PublicKey(prog)});
          for (const a of r.value) { const i = a.account.data.parsed.info; const ui = Number(i.tokenAmount.uiAmount || 0); if (ui > 0) held[i.mint] = (held[i.mint] || 0) + ui; }
        } catch (e) { throw new Error('coin accounts unreadable (' + e.message.slice(0, 40) + ')'); } // Dec 3: don't report SOL-only as the total
      }
      const mints = Object.keys(held);
      if (mints.length) {
        const j = await jup('/price/v3?ids=' + mints.join(','), 8);
        for (const m of mints) usdTotal += held[m] * (num(j?.[m]?.usdPrice) || 0);
      }
      return usdTotal;
    }
  };
}

// One-time fix (Dec 3, 04:16 UTC): TERMINUS's buy was recorded as $33.86 because the bot used a SOL reading taken before
// STANK's $19.31 buy. It really spent $14.43 (+fees) and sold for the recorded amount, a real loss of about $0.33, not $19.74.
function fixTerminus() {
  for (const t of S.closed || []) {
    if (t.sig?.startsWith('62Yr3KqB') && !t.fixed && t.cost > 30) {
      const right = 14.45, delta = t.cost - right;
      t.cost = right; t.pnl = t.out - right; t.entry = t.entry * right / (right + delta); t.fixed = 'cost corrected: a stale wallet reading had added STANK\'s buy';
      S.totalPnl += delta; if (S.day && S.day.key === dayKey(t.at)) S.day.pnl += delta;
      log('Corrected the TERMINUS trade record: real cost $14.45, real result ' + sgn(t.pnl) + ' (it was recorded as -$19.74 by mistake)');
    }
  }
}

// ---------- the rules ----------
// 24h high from 1-minute buckets, seeded from GeckoTerminal 5-min candles on first run
function noteHigh(price) {
  const b = Math.floor(now() / 60e3) * 60e3;
  S.hi = S.hi || [];
  const last = S.hi[S.hi.length - 1];
  if (last && last[0] === b) last[1] = Math.max(last[1], price); else S.hi.push([b, price]);
  S.hi = S.hi.filter(([t]) => t >= now() - 25 * 3.6e6); // 25h kept so the 24h-change check can see 24h ago
}
// Review strategy fix 1 (Dec 3): the coin's normal swing. Median 5-minute high-to-low range over the last 2-3 hours,
// as a % of price. A stop tighter than ~2.5x that gets hit by ordinary noise.
function noisePct() {
  const h = S.hist.filter(([t]) => t >= now() - 3 * 3.6e6); if (h.length < 12) return null;
  const rs = []; let b = [];
  for (const [t, v] of h) { if (b.length && t - b[0][0] >= 5 * 60e3) { const vs = b.map(x => x[1]); rs.push((Math.max(...vs) / Math.min(...vs) - 1) * 100); b = []; } b.push([t, v]); }
  if (rs.length < 6) return null;
  rs.sort((a, c) => a - c); return rs[Math.floor(rs.length / 2)];
}
function high24() {
  const h = (S.hi || []).filter(([t]) => t >= now() - 24 * 3.6e6);
  if (!h.length || (!S.seeded && h[0][0] > now() - 6 * 3.6e6)) return null; // need real history first
  return Math.max(...h.map(x => x[1]));
}
function seedFrom(rows) { // rows: [ts(sec), o, h, l, c] 5-minute candles
  S.hi = S.hi || [];
  for (const [ts, o, h, l, c] of rows) { if (ts * 1000 >= now() - 25 * 3.6e6) S.hi.push([ts * 1000, +h]); if (ts * 1000 >= now() - 4 * 3.6e6) S.hist.push([ts * 1000, +c]); }
  S.hist.sort((a, b) => a[0] - b[0]); S.hi.sort((a, b) => a[0] - b[0]);
  if (rows.length) { S.seeded = true; log('Loaded ' + rows.length + ' price candles (shared candle feed). 24h high is $' + Math.max(...S.hi.map(x => x[1])).toPrecision(4)); }
}
async function seedHistory() {
  if (S.seeded || process.env.MOCK_MARKET) { if (process.env.MOCK_MARKET) S.seeded = true; return; }
  if (process.env.CANDLE_FEED) return; // on the server the shared candle feed seeds it (see refreshLevels)
  try {
    if (!cfg.pool) { const p = await getJSON('https://api.geckoterminal.com/api/v2/networks/solana/tokens/' + MINT + '/pools?page=1'); cfg.pool = p?.data?.[0]?.attributes?.address; if (!cfg.pool) throw new Error('no pool found'); }
    const d = await getJSON('https://api.geckoterminal.com/api/v2/networks/solana/pools/' + cfg.pool + '/ohlcv/minute?aggregate=5&limit=300&currency=usd&token=base');
    const rows = d?.data?.attributes?.ohlcv_list || [];
    S.hi = S.hi || [];
    for (const [ts, o, h, l, c] of rows) { if (ts * 1000 >= now() - 25 * 3.6e6) S.hi.push([ts * 1000, +h]); if (ts * 1000 >= now() - 4 * 3.6e6) S.hist.push([ts * 1000, +c]); }
    S.hist.sort((a, b) => a[0] - b[0]);
    S.hi.sort((a, b) => a[0] - b[0]);
    if (rows.length) { S.seeded = true; log('Loaded ' + rows.length + ' price candles. 24h high is $' + Math.max(...S.hi.map(x => x[1])).toPrecision(4)); }
  } catch (e) { log('Couldn\'t load past prices (' + e.message + '). Will build the 24h high from scratch.'); }
}
// 1-hour uptrend: price above where it was an hour ago, and the 15-min average above the 60-min average
function uptrend1h(price) {
  const h = S.hist.filter(([t]) => t >= now() - 65 * 60e3);
  if (!h.length || h[0][0] > now() - 55 * 60e3) return 'Collecting an hour of prices for the trend check';
  const avg = mins => { const xs = h.filter(([t]) => t >= now() - mins * 60e3).map(x => x[1]); return xs.reduce((a, b) => a + b, 0) / xs.length; };
  const hourAgo = h[0][1];
  if (price <= hourAgo) return '1-hour trend still down (price under where it was an hour ago)';
  if (avg(15) <= avg(60)) return '1-hour trend not turning up yet';
  return true;
}
// pullback-v1 (owner Dec 10 10:18 PM CT "No set it up now with your rules" + "Live trading"): a coin up on the day, 12 h and
// 6 h but down this hour is a pullback inside an uptrend. Once the dip stops (the hour's low is 10+ min old, the last 5 min
// held 0.3%+ above it = a higher low, price above that low, and more buying than selling in the last 5 min) it counts as
// the 1-hour trend for confidence and the down-hour limit is skipped. Confidence 78+ and every safety check still apply.
const PULLBACK_ON = process.env.PULLBACK !== 'off', PULLBACK_V = 'pullback-v1';
function pullbackSetup(price, info) {
  if (!PULLBACK_ON || !info || !(info.ch24h > 0) || !(info.ch6h > 0) || !(info.ch1h < 0) || !price) return null;
  const h12 = (S.hi || []).filter(([t]) => t <= now() - 11.75 * 3.6e6 && t >= now() - 12.5 * 3.6e6); if (!h12.length || !(price > h12[h12.length - 1][1])) return null; // up on 12 h (vs that hour's high: strict)
  const h = S.hist.filter(([t]) => t >= now() - 60 * 60e3); if (h.length < 10 || h[0][0] > now() - 50 * 60e3) return null;
  let lo = Infinity, tLo = 0; for (const [t, v] of h) if (v < lo) { lo = v; tLo = t; }
  if (now() - tLo < 10 * 60e3) return null; // the dip is still making new lows
  const l5 = h.filter(([t]) => t >= now() - 5 * 60e3).map(x => x[1]); if (l5.length < 2) return null;
  const low5 = Math.min(...l5, price); if (!(low5 >= lo * 1.003) || !(price > low5)) return null; // higher low, price back above it
  if (!(info.buy5m > info.sell5m)) return null; // net buying on the bounce
  return {v: PULLBACK_V, ch1h: info.ch1h, ch6h: info.ch6h, ch24h: info.ch24h, hourLow: lo, low5, buy5m: info.buy5m, sell5m: info.sell5m};
}
// ---------- Support and resistance lines (owner, Dec 2): from the 1-hour, daily and weekly charts ----------
// Turning points (a low with higher lows on both sides = support; a high with lower highs = resistance) on each chart,
// grouped when within 3% of each other. Refreshed every 15 min from GeckoTerminal candles.
function pivots(rows, n, src, out) {
  for (let i = n; i < rows.length - n; i++) {
    const w = rows.slice(i - n, i + n + 1);
    if (rows[i].l <= Math.min(...w.map(r => r.l))) out.push({v: rows[i].l, src});
    if (rows[i].h >= Math.max(...w.map(r => r.h))) out.push({v: rows[i].h, src});
  }
}
let levelsStart = 0, levelsBackoff = 3 * 60e3;
// Chart lines from candles, shared by the direct download and the shared candle feed. hr/day rows: {t(ms), h, l, c}
function levelsFrom(hr, day, src, dataAt = now()) {
  const wk = []; // weekly candles built from the daily ones
  for (const d of day) { const key = Math.floor(d.t / 6048e5); const w = wk[wk.length - 1]; if (w && w.key === key) { w.h = Math.max(w.h, d.h); w.l = Math.min(w.l, d.l); w.c = d.c; } else wk.push({key, t: d.t, h: d.h, l: d.l, c: d.c}); }
  const pts = [];
  pivots(hr, 2, '1h', pts); pivots(day, 2, 'daily', pts); pivots(wk, 1, 'weekly', pts);
  if (day.length) { pts.push({v: Math.min(...day.map(d => d.l)), src: 'all-time low'}); pts.push({v: Math.max(...day.map(d => d.h)), src: 'all-time high'}); }
  pts.sort((a, b) => a.v - b.v);
  const lines = [];
  for (const x of pts) { const g = lines[lines.length - 1]; if (g && x.v <= g.lo * 1.03) { g.vs.push(x.v); g.src.add(x.src); } else lines.push({lo: x.v, vs: [x.v], src: new Set([x.src])}); }
  S.levels = {at: dataAt, lines: lines.map(g => ({v: g.vs.reduce((a, b) => a + b, 0) / g.vs.length, touches: g.vs.length, src: [...g.src].join('+')})), bars: hr.length + '/' + day.length + '/' + wk.length, src};
  S.bars = {at: dataAt, h1: hr.slice(-48).map(r => [r.t, r.h, r.l, r.c]), d1: day.slice(-30).map(r => [r.t, r.h, r.l, r.c]), src}; // at = when the candles were downloaded
}
let feedAt = 0;
async function refreshLevels() {
  if (process.env.MOCK_MARKET) return;
  // Shared candle feed (Dec 3, assignment #8): on the server the candles come from one shared downloader (open trades
  // first). Asking it is a local call, so it's checked every minute; lines are rebuilt only when new candles arrived.
  if (process.env.CANDLE_FEED) {
    if (now() - feedAt < 60e3) return; feedAt = now();
    try {
      const f = await getJSON(process.env.CANDLE_FEED + '?mint=' + MINT + '&pool=' + (cfg.pool || '') + '&p=' + (S.pos ? 1 : 5) + (S.seeded ? '' : '&m5=1'));
      if (f.pool && !cfg.pool) cfg.pool = f.pool;
      if (!S.seeded && f.m5?.rows?.length) seedFrom(f.m5.rows.map(r => [r.t / 1000, r.o, r.h, r.l, r.c]));
      S.candles = {at: now(), h1: f.h1 ? {n: f.h1.n, ageMin: f.h1.ageMin, lastForming: f.h1.lastForming} : null, d1: f.d1 ? {n: f.d1.n, ageMin: f.d1.ageMin, lastForming: f.d1.lastForming} : null, err: f.err || null};
      if (f.h1?.rows?.length && f.d1?.rows?.length) {
        levelsFrom(f.h1.rows, f.d1.rows, 'shared feed', now() - f.h1.ageMin * 6e4); // cheap: a few hundred candles
      }
    } catch (e) {}
    return;
  }
  if (S.levels && now() - S.levels.at < 30 * 60e3) return;
  // spread the chart downloads out so all the bots don't hit GeckoTerminal at once (it rate-limits)
  if (!levelsStart) levelsStart = now() + Math.random() * (S.levels ? 20 : 6) * 60e3;
  if (now() < levelsStart) return;
  if (S.levelsTryAt && now() - S.levelsTryAt < levelsBackoff) return;
  if (exitBusy()) return; // priority 6: chart lines wait while any bot is selling
  S.levelsTryAt = now();
  try {
    if (!cfg.pool) { const p = await getJSON('https://api.geckoterminal.com/api/v2/networks/solana/tokens/' + MINT + '/pools?page=1'); cfg.pool = p?.data?.[0]?.attributes?.address; if (!cfg.pool) throw new Error('no pool found'); }
    const get = async (tf, limit) => {
      const d = await getJSON('https://api.geckoterminal.com/api/v2/networks/solana/pools/' + cfg.pool + '/ohlcv/' + tf + '?aggregate=1&limit=' + limit + '&currency=usd&token=base');
      return (d?.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c]) => ({t: t * 1000, h: +h, l: +l, c: +c})).sort((a, b) => a.t - b.t);
    };
    const hr = await get('hour', 168), day = await get('day', 180);
    const wk = []; // weekly candles built from the daily ones
    for (const d of day) { const key = Math.floor(d.t / 6048e5); const w = wk[wk.length - 1]; if (w && w.key === key) { w.h = Math.max(w.h, d.h); w.l = Math.min(w.l, d.l); w.c = d.c; } else wk.push({key, t: d.t, h: d.h, l: d.l, c: d.c}); }
    const pts = [];
    pivots(hr, 2, '1h', pts); pivots(day, 2, 'daily', pts); pivots(wk, 1, 'weekly', pts);
    if (day.length) { pts.push({v: Math.min(...day.map(d => d.l)), src: 'all-time low'}); pts.push({v: Math.max(...day.map(d => d.h)), src: 'all-time high'}); }
    pts.sort((a, b) => a.v - b.v);
    const lines = [];
    for (const x of pts) { const g = lines[lines.length - 1]; if (g && x.v <= g.lo * 1.03) { g.vs.push(x.v); g.src.add(x.src); } else lines.push({lo: x.v, vs: [x.v], src: new Set([x.src])}); }
    S.levels = {at: now(), lines: lines.map(g => ({v: g.vs.reduce((a, b) => a + b, 0) / g.vs.length, touches: g.vs.length, src: [...g.src].join('+')})), bars: hr.length + '/' + day.length + '/' + wk.length};
    // Dec 3 (timeframe assignment): keep the last 48 hourly and 30 daily candles from this same download for the
    // per-timeframe confidence. No extra API calls.
    S.bars = {at: now(), h1: hr.slice(-48).map(r => [r.t, r.h, r.l, r.c]), d1: day.slice(-30).map(r => [r.t, r.h, r.l, r.c])};
    S.levelsTryAt = 0; levelsBackoff = 3 * 60e3;
  } catch (e) { levelsBackoff = Math.min(20 * 60e3, levelsBackoff * 1.5) + Math.random() * 60e3; log('Couldn\'t load chart lines (' + e.message.slice(0, 40) + '). Trying again in ' + Math.round(levelsBackoff / 60e3) + ' min.'); }
}
// support = nearest line at or under the price; resistance = nearest line at least 3% above it
function levelsAt(price) {
  const L = S.levels?.lines || [];
  const sup = [...L].reverse().find(x => x.v <= price * 1.005) || null;
  const res = L.find(x => x.v > price * 1.03) || null;
  const next = res ? L.find(x => x.v > res.v * 1.03) || null : null;
  return {sup, res, next};
}
// LBUY: real-money switch for bot-side limit buys (owner's exact OK needed).
const LBUY = true, LBUY_VERSION = 'lbuy-v1', LBUY_CONFIRM = true; // owner Dec 4 2:36 PM CT: "Yes" to "Yes, limit buys at the planned entry" // confirm: owner 2:39 PM CT "Yes confirm"
// Bounce buy: price came down to a support line, held it, and is now bouncing up off it.
function bounceCheck(price) {
  if (!S.levels) return {why: 'Loading the 1h/daily/weekly chart lines'};
  const {sup, res} = levelsAt(price);
  if (!sup) return {why: 'No support line under the price (it is under every past low)'};
  const sv = sup.v, near = (price / sv - 1) * 100;
  S.bounceAt = sv * 1.02;
  const mcS = mcapOf(sv, info);
  const tag = 'support ' + (mcS ? k(mcS) + ' MC' : '$' + sv.toPrecision(4)) + ' (' + sup.src + ')';
  // Owner (Dec 4 1:36 PM CT, lbuy-v1; 2:34 PM CT: "where the analysis sets it"): bot-side limit buy. A buy order rests at the
  // bounce plan's entry (2% above support, the same level the plan already uses) and fills the moment the
  // price touches it (no waiting for a 2% bounce). Every other buy check runs again at that moment (they all run before
  // this rule, every tick). It is cancelled while the price is under 97% of support (setup broken).
  const lvl = S.bounceAt, mcL = mcapOf(lvl, info); // the bounce analysis's own planned entry (2% over support, set above)
  if (LBUY && near > 4) { S.buyAt = lvl; S.limitBuy = {v: LBUY_VERSION, level: lvl, sup: sv, at: S.limitBuy?.level === lvl ? S.limitBuy.at : now()}; return {why: 'Limit buy set at ' + (mcL ? k(mcL) + ' MC' : '$' + lvl.toPrecision(4)) + ' (the plan\'s entry, 2% over ' + tag + '), now ' + near.toFixed(1) + '% above it'}; }
  if (near > 4) return {why: 'Waiting for a pullback to ' + tag + ', now ' + near.toFixed(1) + '% above it'};
  const h = S.hist.filter(([t]) => t >= now() - 60 * 60e3).map(x => x[1]);
  if (h.length < 3) return {why: 'Collecting recent prices'};
  const low = Math.min(...h, price);
  if (LBUY && price < sv * 0.97) { S.limitBuy = null; return {why: 'Limit buy cancelled: fell through ' + tag + '. Waiting for it to hold'}; }
  if (LBUY) {
    S.buyAt = lvl; S.limitBuy = {v: LBUY_VERSION, level: lvl, sup: sv, at: S.limitBuy?.level === lvl ? S.limitBuy.at : now()};
    // lbuy-v2 (owner Dec 4 2:38 PM CT, ChatGPT hybrid): light confirmation. After the first touch of the level, buy only once
    // the price has stayed at or above 99% of support for 60 s and lifted 0.5%+ off its low since the touch (a higher low).
    // The order stays valid up to 2% over the level for 10 min after the touch, so the small lift can still fill.
    const TT = LBUY_CONFIRM && S.limitTouch?.sup === sv && now() - S.limitTouch.at < 10 * 60e3 ? S.limitTouch : null;
    if (LBUY_CONFIRM && price <= lvl && !TT) S.limitTouch = {sup: sv, at: now(), low: price};
    const touch = LBUY_CONFIRM ? (S.limitTouch?.sup === sv && now() - S.limitTouch.at < 10 * 60e3 ? S.limitTouch : null) : null;
    if (touch) {
      touch.low = Math.min(touch.low, price);
      if (touch.low < sv * 0.99) { S.limitTouch = null; return {why: 'Limit buy reset: dipped under ' + tag + ' after touching. Waiting for it to hold'}; }
      if (price > lvl * 1.02) { S.limitTouch = null; return {why: 'Bounced away from the limit level before confirming. Order stays at ' + (mcL ? k(mcL) + ' MC' : '$' + lvl.toPrecision(4))}; }
      const secs = Math.round((now() - touch.at) / 1000);
      if (secs < 60) return {why: 'Touched the limit level on ' + tag + ', checking it holds (' + secs + ' of 60 s)'};
      if (price < touch.low * 1.005) return {why: 'Holding ' + tag + ' for ' + secs + ' s, waiting for a small lift (0.5%) off the low'};
    } else if (price > lvl) return {why: 'Limit buy set at ' + (mcL ? k(mcL) + ' MC' : '$' + lvl.toPrecision(4)) + ' (the plan\'s entry, 2% over ' + tag + '), now ' + ((price / lvl - 1) * 100).toFixed(1) + '% above it'};
    if (!res) return {why: 'At the limit buy level on ' + tag + ', but no resistance line above to aim for'};
    const stopL = sv * 0.96, rrL = (res.v * 0.98 - price) / (price - stopL);
    if (rrL < 1.5) return {why: 'At the limit buy level on ' + tag + ', but resistance is too close (reward only ' + rrL.toFixed(1) + 'x the risk)'};
    return {ok: true, limitFill: true, buyAt: lvl * 1.01, sup: sv, res: res.v, stop: stopL, why: 'Limit buy filled at ' + tag + ' (level ' + (mcL ? k(mcL) + ' MC' : '$' + lvl.toPrecision(4)) + '), next resistance ' + (mcapOf(res.v, info) ? k(mcapOf(res.v, info)) + ' MC' : '$' + res.v.toPrecision(4)) + ', reward ' + rrL.toFixed(1) + 'x the risk'};
  }
  if (low < sv * 0.97) return {why: 'Fell through ' + tag + '. Waiting for it to hold'};
  if (low > sv * 1.02) return {why: 'Near ' + tag + ' but hasn\'t tested it yet'};
  if (price < low * 1.02) return {why: 'Testing ' + tag + '. Waiting for a 2% bounce off it'};
  if (!res) return {why: 'Bounced off ' + tag + ', but no resistance line above to aim for'};
  const stop = sv * 0.96, rr = (res.v * 0.98 - price) / (price - stop);
  if (rr < 1.5) return {why: 'Bounced off ' + tag + ', but resistance is too close (reward only ' + rr.toFixed(1) + 'x the risk)'};
  return {ok: true, buyAt: Math.min(price * 1.01, sv * 1.05), sup: sv, res: res.v, stop, why: 'Bounced off ' + tag + ', next resistance ' + (mcapOf(res.v, info) ? k(mcapOf(res.v, info)) + ' MC' : '$' + res.v.toPrecision(4)) + ', reward ' + rr.toFixed(1) + 'x the risk'};
}
// Selling a bounce trade (owner, Dec 2): don't auto-sell at the first resistance. If it breaks through, hold for the next
// leg and move the stop up under the old resistance. If it goes sideways, keep holding. Sell only if it's rejected and
// falls back (and the gain is a real amount), or the stop or a rug exit hits.
function bounceExit(p, price, bigEnough) {
  const B = p.bounce;
  B.stop = Math.max(B.stop, p.entry * (1 - (p.stopPct ?? cfg.stopLossPct) / 100));
  if (price <= B.stop) return [B.stop > p.entry ? 'Stop under the old resistance (locked in gain)' : 'Stop loss (fell under support)', true];
  if (price >= B.res * 1.03) { // broke through: ride the next leg
    const old = B.res, nx = levelsAt(price).res;
    B.stop = Math.max(B.stop, old * 0.97); B.res = nx ? nx.v : old * 1.3; B.reached = false; B.legs = (B.legs || 0) + 1;
    log('Broke through resistance. Holding for the next leg (next line ' + (mcapOf(B.res, info) ? k(mcapOf(B.res, info)) + ' MC' : '$' + B.res.toPrecision(4)) + '). Stop moved up under the old resistance.');
    return null;
  }
  if (!B.reached && price >= B.res * 0.98) { B.reached = true; B.top = price; log('Reached resistance. Not selling yet: giving it room to break through or go sideways.'); }
  if (B.reached) {
    B.top = Math.max(B.top || price, price);
    if (price <= Math.min(B.res, B.top) * 0.93 && bigEnough) return ['Rejected at resistance and fell back: took the profit'];
  }
  return null;
}
const mcapOf = (price, info) => info?.supply ? price * info.supply : null;
const k = v => '$' + Math.round(v / 1000) + 'K';

// ---------- rug-pull guard (cfg.rugGuard) ----------
// Watches the coin's own on-chain stats from Jupiter every 15-30 seconds and keeps the last 2 hours.
// A check is skipped only when Jupiter doesn't report that number.
function noteRug(info) {
  if (!info) return;
  S.rug = (S.rug || []).filter(r => r[0] >= now() - 2 * 3.6e6);
  S.rug.push([now(), info.liq ?? null, info.holders ?? null, info.top10 ?? null, info.devPct ?? null]);
}
const rugAt = mins => { const t = now() - mins * 60e3; return (S.rug || []).filter(r => r[0] >= t); };
const maxOf = (rows, i) => Math.max(...rows.map(r => r[i]).filter(Number.isFinite));
const minOf = (rows, i) => Math.min(...rows.map(r => r[i]).filter(Number.isFinite));
const RUG_CONFIRM = false, RUG_LIQ_CONFIRM_MIN = 3, RUG_CONFIRM_VERSION = 'rugc-v1';
function rugFlags(info, holding) {
  if (!cfg.rugGuard || !info) return null;
  const f = [], h1 = rugAt(60), m10 = rugAt(10);
  if (info.mintOff === false) f.push('mint authority is on (more coins can be printed)');
  if (info.freezeOff === false) f.push('freeze authority is on');
  if (info.sus) f.push('Jupiter marks the coin as suspicious');
  if (!holding && String(info.organic || '').toLowerCase() === 'low') f.push('mostly bot trading');
  const liqHi = maxOf(holding ? rugAt(holding) : h1, 1), liqHi10 = maxOf(m10, 1);
  // Dec 3 look-back on WARREN: both "liquidity pulled ~40%" sells were one bad reading (58K and 63K between 96-100K
  // readings). While holding, a liquidity drop now has to show on two readings in a row (about 15 sec) to count.
  const prevLiq = holding && S.rug?.length >= 2 ? S.rug[S.rug.length - 2][1] : null;
  // Dec 4 (owner, RINGS sold on a likely false 38% reading, then spiked): while holding, a liquidity drop must stay
  // under the limit for RUG_LIQ_CONFIRM_MIN minutes on every reading (rugc-v1). If the price is also 10%+ under its
  // 10-min high, the old 2-readings rule still sells at once. Mint/freeze/dev/holder flags are unchanged.
  const hs0 = S.hist.filter(([t]) => t >= now() - 10 * 60e3).map(x => x[1]), pxDrop10 = hs0.length ? (1 - hs0[hs0.length - 1] / Math.max(...hs0)) * 100 : 0;
  const liqHeld = (lim) => { const w = (S.rug || []).filter(r => r[0] >= now() - RUG_LIQ_CONFIRM_MIN * 60e3);
    return w.length >= 2 && w[0][0] <= now() - (RUG_LIQ_CONFIRM_MIN - 0.5) * 60e3 && w.every(r => !Number.isFinite(r[1]) || r[1] < lim); };
  const liqLow = (lim) => info.liq < lim && (!holding || (Number.isFinite(prevLiq) && prevLiq < lim && (!RUG_CONFIRM || pxDrop10 >= 10 || liqHeld(lim))));
  if (Number.isFinite(info.liq) && Number.isFinite(liqHi) && liqLow(liqHi * (1 - (cfg.rugLiqDropPct ?? 30) / 100))) f.push('liquidity pulled ' + Math.round((1 - info.liq / liqHi) * 100) + '%');
  else if (Number.isFinite(info.liq) && Number.isFinite(liqHi10) && liqLow(liqHi10 * 0.8)) f.push('liquidity fell ' + Math.round((1 - info.liq / liqHi10) * 100) + '% in 10 min');
  if (!holding && Number.isFinite(info.top10) && info.top10 > (cfg.maxTop10Pct ?? 40)) f.push('top 10 wallets hold ' + Math.round(info.top10) + '%');
  const t10lo = minOf(h1, 3);
  if (Number.isFinite(info.top10) && Number.isFinite(t10lo) && info.top10 - t10lo >= 8) f.push('big wallets piling up (+' + Math.round(info.top10 - t10lo) + ' pts of supply in 1h)');
  const devHi = maxOf(h1, 4);
  if (Number.isFinite(info.devPct) && Number.isFinite(devHi) && devHi - info.devPct >= 1) f.push('dev wallet selling (' + devHi.toFixed(1) + '% → ' + info.devPct.toFixed(1) + '%)');
  const hLo = minOf(h1, 2), hHi = maxOf(h1, 2);
  if (Number.isFinite(info.holders) && Number.isFinite(hLo) && hLo > 0 && info.holders > hLo * 1.5 && !holding) f.push('holders jumped ' + Math.round((info.holders / hLo - 1) * 100) + '% in 1h (possible fake wallets)');
  if (Number.isFinite(info.holders) && Number.isFinite(hHi) && info.holders < hHi * 0.9) f.push('holders dropped ' + Math.round((1 - info.holders / hHi) * 100) + '% in 1h');
  // Owner (Dec 2, "sold FLOAT a little too early"): while holding, heavy selling alone isn't a rug sign. It only counts
  // when the price has also really dropped (10%+ under its 10-min high). Liquidity, dev, mint/freeze flags stay instant.
  const hs = S.hist.filter(([t]) => t >= now() - 10 * 60e3).map(x => x[1]), lastPx = hs[hs.length - 1], drop10 = hs.length ? (1 - lastPx / Math.max(...hs)) * 100 : 0;
  if ((!holding || drop10 >= 10) && Number.isFinite(info.sell5m) && Number.isFinite(info.buy5m) && info.sell5m > 1000 && info.sell5m > (holding ? 5 : 3) * Math.max(info.buy5m, 1)) f.push('heavy selling (5-min sells ' + (info.sell5m / Math.max(info.buy5m, 1)).toFixed(1) + 'x buys)');
  return f.length ? f : null;
}
function chartFlags(price) {
  const h = S.hist.filter(([t]) => t >= now() - 21 * 60e3);
  if (h.length < 3 || h[0][0] > now() - 14 * 60e3) return ['not enough chart history yet'];
  const f = [], top = Math.max(...h.map(x => x[1]));
  for (let i = 1; i < h.length; i++) if (h[i][1] < h[i - 1][1] * 0.8) { f.push('price dropped ' + Math.round((1 - h[i][1] / h[i - 1][1]) * 100) + '% in one step in the last 20 min'); break; }
  if (price < top * 0.7) f.push('price is ' + Math.round((1 - price / top) * 100) + '% under its 20-min high');
  return f.length ? f : null;
}
// Price about 24h ago (from the 1-minute/5-minute high buckets). null if history is too short.
function price24hAgo() {
  const h = (S.hi || []).filter(([t]) => t <= now() - 23.75 * 3.6e6 && t >= now() - 24.5 * 3.6e6);
  return h.length ? h[h.length - 1][1] : null;
}
// Latest confirmed 1-hour swing high: an hourly bar whose high beats the 2 bars on each side.
function swingHigh1h() {
  const bars = new Map();
  for (const [t, v] of S.hi || []) { const k = Math.floor(t / 3.6e6); bars.set(k, Math.max(bars.get(k) || 0, v)); }
  const ks = [...bars.keys()].sort((a, b) => a - b), cur = Math.floor(now() / 3.6e6);
  const hs = ks.filter(k => k < cur).map(k => bars.get(k));
  for (let i = hs.length - 3; i >= 2; i--) if (hs[i] > hs[i - 1] && hs[i] > hs[i - 2] && hs[i] > hs[i + 1] && hs[i] > hs[i + 2]) return hs[i];
  return null;
}
// ---------- whole-market check (owner: when the market is down, almost everything falls) ----------
let mktAt = 0;
const MKT_V2 = process.env.MKT_V2 !== 'off'; // owner Dec 5 8:34 AM CT "Yes to all 3"
const MKT_HOT = process.env.MKT_HOT !== 'off'; // mkt-hot-v1
const CONFRISK = process.env.CONFRISK !== 'off'; // confrisk-v1
const DBO_V = 'dbo-live-v1', DBO_ON = process.env.DBO !== 'off', DBO_MIN_MC = 5e5; // dbo-live-v1 (owner Dec 11 5:47 PM CT)
const MKT_DAY = process.env.MKT_DAY !== 'off', MKT612 = process.env.MKT612 !== 'off'; // mkt-612-v1: 40% day + 20% 12h + 20% 6h + 20% hour (env MKT612=off -> 70/30)
// // mkt-day-v1 (owner Dec 8 7:38 AM CT): confidence market points use 70% day + 30% hour
async function refreshMarket() {
  if (cfg.marketFilter === false || process.env.MOCK_MARKET || now() - mktAt < 5 * 60e3) return;
  mktAt = now();
  try {
    // mkt-hot-v1 (owner Dec 11 7:46 AM CT "1 go"): the market reading = Jupiter's hot lists (the coins that are moving), written
    // by the server every 5 min. Same hour/6h/12h/day blend, from the hot readings only (until 6 h of them exist, fewer parts count).
    if (MKT_HOT && process.env.STATE_ROOT) { try { const hh = JSON.parse(fs.readFileSync(process.env.STATE_ROOT + '/audit-data/market-hot-history.json', 'utf8')), last = hh[hh.length - 1];
      if (last && now() - last.at < 20 * 60e3) {
        S.market = {up1h: last.up1h, med1h: last.med1h, n: last.n, at: now(), hot: true};
        const avg = hrs => { const v = hh.filter(x => x.at > now() - hrs * 3.6e6 && Number.isFinite(x.up1h)); return v.length >= hrs * 10 ? v.reduce((t, x) => t + x.up1h, 0) / v.length : null; };
        S.market.h6 = avg(6); S.market.h12 = avg(12); const d = avg(24); if (d != null) S.market.day = d;
        if (S.market.h6 == null || S.market.h12 == null || S.market.day == null) { const parts = [[S.market.day, 0.4], [S.market.h12, 0.2], [S.market.h6, 0.2], [last.up1h, 0.2]].filter(([x]) => x != null), w = parts.reduce((t, [, k]) => t + k, 0); S.market.blendNow = parts.reduce((t, [x, k]) => t + x * k, 0) / w; }
        return; } } catch (e) {} }
    const j = await getJSON('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json?t=' + now());
    const cs = (j.coins || []).filter(c => Number.isFinite(c.ch1h) && (MKT_V2 && (j.coins || []).some(x => x.breadth2) ? c.breadth2 === true : c.breadth !== false)); // mkt-v2: $1M+ memecoins only, once approved // same 50 coins as before the screener was widened (Dec 3)
    if (cs.length < 10 || now() - j.updated > 60 * 60e3) { S.market = {unknown: true, why: cs.length < 10 ? 'too few coins in the market reading' : 'market reading is over 1 hour old', at: now()}; return; }
    const v = cs.map(c => c.ch1h).sort((a, b) => a - b);
    S.market = {up1h: cs.filter(c => c.ch1h > 0).length / cs.length, med1h: v[v.length >> 1], n: cs.length, at: now()};
    // mkt-day-v1 (owner Dec 8 7:38 AM CT "Yes do it" = market score 70% day + 30% hour): the day reading is the 24-hour average
    // of the server's hourly breadth readings (audit-data/market-history.json). Used only for the confidence market points.
    try { const h = JSON.parse(fs.readFileSync(process.env.STATE_ROOT + '/audit-data/market-history.json', 'utf8')), w = h.filter(x => x.at > now() - 864e5 && Number.isFinite(x.up1h));
      if (w.length >= 100) S.market.day = w.reduce((t, x) => t + x.up1h, 0) / w.length;
      // mkt-612-v1 (owner Dec 10 8:16 PM CT "also include the 12 hour mark and the 6 hour mark"; 8:17 PM "Just do it now"): 6 h and 12 h averages too
      const avg = hrs => { const v = h.filter(x => x.at > now() - hrs * 3.6e6 && Number.isFinite(x.up1h)); return v.length >= hrs * 6 ? v.reduce((t, x) => t + x.up1h, 0) / v.length : null; };
      S.market.h6 = avg(6); S.market.h12 = avg(12); } catch (e) {}
  } catch (e) {
    // Owner (Dec 3, review #5): no fresh market reading counts as a DOWN market (stricter buys), never as healthy.
    // A good reading from the last hour is still used.
    if (!S.market || S.market.unknown || now() - (S.market.at || 0) > 60 * 60e3) S.market = {unknown: true, why: 'market reading unavailable', at: now()};
  }
}
// Coin's own change over about the last hour, in %
function own1h(price) {
  const h = S.hist.filter(([t]) => t >= now() - 65 * 60e3);
  return h.length && h[0][0] <= now() - 50 * 60e3 ? (price / h[0][1] - 1) * 100 : null;
}
// Is any other bot holding a trade right now? (server runs every bot side by side; their result files sit together)
function othersHolding() {
  const root = process.env.STATE_ROOT; if (!root) return null;
  const me = new URL('file://' + STATE_FILE).pathname, out = [];
  try {
    for (const b of fs.readdirSync(root)) for (const f of (() => { try { return fs.readdirSync(root + '/' + b); } catch (e) { return []; } })().filter(f => f.endsWith('.json'))) { // skips files such as cash-reservations.json
      const p = root + '/' + b + '/' + f; if (p === me) continue;
      try { const o = JSON.parse(fs.readFileSync(p, 'utf8')); if (o.mode === 'live' && o.pos) out.push(o.cfg?.coinName || f); } catch (e) {}
    }
  } catch (e) { return null; }
  return out;
}
// Owner (Dec 4 1:28 PM CT): momentum-only daily loss stop. Realized momentum losses today across ALL bots (their result
// files sit together) of $10 or more pause new momentum buys until tomorrow. Open trades keep their own stops.
const MOM_NO_REBUY = false; // mom-norebuy-v1
const MOM_DAY_LOSS_USD = 10, MOM_MAX_RT_PCT = 2, MOM_FEE_USD = 0.02; // fees: network + priority, both sides (about $0.01 a swap)
function momDayPnl() {
  const root = process.env.STATE_ROOT, today = dayKey(now()); let sum = 0;
  const add = o => { for (const c of o?.closed || []) { if (c.mom && c.pnl != null && dayKey(c.at) === today) sum += c.pnl; } };
  if (!root) { add(S); return sum; }
  try {
    for (const b of fs.readdirSync(root)) for (const f of (() => { try { return fs.readdirSync(root + '/' + b); } catch (e) { return []; } })().filter(f => f.endsWith('.json'))) {
      try { const o = JSON.parse(fs.readFileSync(root + '/' + b + '/' + f, 'utf8')); if (o.mode === 'live') add(o); } catch (e) {}
    }
  } catch (e) { return null; }
  return sum;
}
// Dec 3: open trades across ALL bots (their result files sit together on the server), valued at their last price.
// Used for the account total when the wallet's coin accounts can't be read (the free Solana server keeps refusing).
function openTradesCount() { // max2-v1: live open trades across all bots (state files)
  const root = process.env.STATE_ROOT; if (!root) return 0;
  let n = 0;
  try { for (const b of fs.readdirSync(root)) for (const f of (() => { try { return fs.readdirSync(root + '/' + b); } catch (e) { return []; } })().filter(f => f.endsWith('.json'))) { try { const o = JSON.parse(fs.readFileSync(root + '/' + b + '/' + f, 'utf8')); if (o.mode === 'live' && o.pos) n++; } catch (e) {} } } catch (e) {}
  return n;
}
function openTradesUsd() {
  const root = process.env.STATE_ROOT; if (!root) return 0;
  let sum = 0;
  try {
    for (const b of fs.readdirSync(root)) for (const f of (() => { try { return fs.readdirSync(root + '/' + b); } catch (e) { return []; } })().filter(f => f.endsWith('.json'))) { // skips files such as cash-reservations.json
      try { const o = JSON.parse(fs.readFileSync(root + '/' + b + '/' + f, 'utf8')); if (o.mode === 'live' && o.pos) sum += (o.pos.qty && o.pos.last ? o.pos.qty * o.pos.last : o.pos.cost) || 0; } catch (e) {}
    }
  } catch (e) {}
  return sum;
}
// Owner (Dec 3): buy pause. The server keeps one switch in audit-data/control.json: the owner's Pause button, or the
// automatic stop when the whole wallet falls 60% in a day. While it's on: no new buys and no adds. Stops and sells keep
// running, nothing is sold because of it. If the switch can't be read, buying stays off (safe side).
function buyPause() {
  const root = process.env.STATE_ROOT; if (!root) return null;
  let t; try { t = fs.readFileSync(root + '/audit-data/control.json', 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : 'the pause switch could not be read'; }
  try { const c = JSON.parse(t); return c.paused ? (c.why || 'paused by the owner') : null; } catch (e) { return 'the pause switch could not be read'; }
}
function strongSignal(info) {
  if (cfg.kind === 'new' || S.downMarket || !live) return null;
  if (!(info?.buy5m > info?.sell5m)) return null;
  const others = othersHolding(); if (others == null || others.length) return null;
  return `strong signal: buyers ${Math.round(info.buy5m)} vs sellers ${Math.round(info.sell5m)} (5 min), market OK, no other trade open`;
}
// ---------- Confidence score (owner, Dec 3): 0-100 for each coin, checked every few seconds ----------
// Decides buy size (25% of the balance when high) and whether the bot may add to a trade it already holds.
// Owner (Dec 3, review #5): unknown or stale market = down market. Only bots with the market filter switched off skip it.
const marketDown = () => cfg.marketFilter === false || process.env.MOCK_MARKET ? false : !S.market || !!S.market.unknown || S.market.up1h < (cfg.downMarketBreadth ?? 0.40);
const clamp01 = v => Math.max(0, Math.min(1, v));
function confidence(price, info) {
  let n = 0; const yes = [], no = [];
  const add = (ok, pts, good, bad) => { if (ok) { n += pts; yes.push(good); } else if (bad) no.push(bad); };
  const holdMin = S.pos ? Math.max(1, (now() - S.pos.at) / 60e3) : 0;
  const red = info ? (rugFlags(info, holdMin) || (S.pos ? null : chartFlags(price))) : ['no coin data'];
  add(!red, 20, 'rug check clean', 'rug flag');
  // Owner (Dec 3, 2:19 PM CT): a red market is a WEIGHTED part of confidence, not a block. Market health gives 0-15
  // points by breadth (share of the 50 top coins up this hour): 15 at 50%+, 0 at 20% or less. Under 40% there is also
  // a penalty of up to 15 (40% -> 0, 0% -> 15). No reading counts as a weak market (30%), never as healthy.
  if (updh(info)) { n += 15; yes.push('market skipped (coin up 1%+ on the hour and the day)'); } else
  { const known = S.market && !S.market.unknown, m612 = MKT612 && Number.isFinite(S.market?.day) && Number.isFinite(S.market?.h6) && Number.isFinite(S.market?.h12), b = known && Number.isFinite(S.market.up1h) ? (S.market.hot && S.market.blendNow != null ? S.market.blendNow : m612 ? 0.4 * S.market.day + 0.2 * S.market.h12 + 0.2 * S.market.h6 + 0.2 * S.market.up1h : MKT_DAY && Number.isFinite(S.market.day) ? 0.7 * S.market.day + 0.3 * S.market.up1h : S.market.up1h) : 0.3;
    const pts = Math.round(15 * clamp01((b - 0.2) / 0.3)), pen = b < 0.4 ? Math.round((0.4 - b) / 0.4 * 15) : 0;
    n += pts - pen;
    if (pts >= 15) yes.push('market OK'); else no.push((known ? 'market weak (' + Math.round(b * 100) + '% of top coins up' + (m612 ? ', day ' + Math.round(S.market.day * 100) + '%, 12h ' + Math.round(S.market.h12 * 100) + '%, 6h ' + Math.round(S.market.h6 * 100) + '%, hour ' + Math.round(S.market.up1h * 100) + '%' : MKT_DAY && Number.isFinite(S.market.day) ? ', day ' + Math.round(S.market.day * 100) + '% + hour ' + Math.round(S.market.up1h * 100) + '%' : '') + ')' : 'no market reading (counted as weak)') + ': ' + pts + '/15' + (pen ? ', −' + pen : '')); }
  add(info?.buy5m > info?.sell5m, 15, 'more buyers than sellers', 'more sellers than buyers');
  { const u1 = uptrend1h(price) === true, pb = !u1 && pullbackSetup(price, info); add(u1 || !!pb, 15, pb ? 'pullback bounce (up day/12h/6h, dip holding, buyers)' : '1h trend up', '1h trend not up'); }
  const sup = S.levels?.support, nearSup = sup && price >= sup * 0.98 && price <= sup * 1.08;
  add(S.bounceBuy || nearSup || (S.pos?.bounce?.legs > 0), 15, S.pos?.bounce?.legs ? 'broke through resistance' : 'at support', 'not near support');
  add((info?.liq ?? 0) >= 100000, 10, 'liquidity $100K+', 'liquidity under $100K');
  const d24 = price24hAgo(), up24 = info?.ch24h != null ? info.ch24h > 0 : d24 ? price > d24 : null;
  add(up24 === true, 10, 'up on the day', up24 === false ? 'down on the day' : 'no 24h reading');
  if (info?.ch24h != null && info.ch24h < -1) { const pen = Math.min(15, Math.round(-info.ch24h / 3)); if (pen) { n -= pen; no.push('down ' + info.ch24h.toFixed(0) + '% today (−' + pen + ')'); } }
  // Owner (Dec 3): right after a losing sell on this coin, a "recent loss" penalty: -25 at the sell, fading to 0 over
  // 30 minutes. Strong signals (a real V-bounce) can still outweigh it; weak ones can't.
  const lossMin = S.lastLossAt && !S.pos ? (now() - S.lastLossAt) / 60e3 : 99;
  if (lossMin < 30) { const pen = Math.round(25 * (1 - lossMin / 30)); n -= pen; no.push(`just lost on this coin (−${pen}, fades in ${Math.ceil(30 - lossMin)} min)`); }
  // Owner (Dec 4, 7:08 AM CT; rules 2026-12-04a): the free buyer/holder data (Jupiter tokens/v2 via dem-v1) and a volume
  // climax are WEIGHTED, modest factors (net -10 .. +13), never hard gates. scoreOld = the score before them (kept for cmp).
  // Every adjustment is recorded in `adj` (S.confAdj -> cmp records and the position's buy record). Missing or stale (>120 s)
  // demand data gives NO positive points (adj.fresh=false).
  // PROVISIONAL, UNCALIBRATED thresholds (Dec 4): 55% buy share, 1.2x organic pace and 4x volume were set by judgment when
  // the owner asked for action, not fitted to data. 4x matches the review's "four times normal volume"; 1.2x ("20% above
  // the 6-hour pace") and 55% were picked as "clearly above even". Re-check them at the cmp-v1 checkpoint before relying on them.
  // Rules 2026-12-04b: the demand/climax adjustments live in bot/xs.mjs demandAdj() (pure, unit-tested in bot/test/entry-tests.mjs).
  // calm-conf-v1 (owner Dec 6 3:51 PM CT "that needs to be part of the confidence number. Go ahead and build it and launch it"):
  // a coin that moves too little to beat trading costs (normal hourly swing under 3%, the entry check's bar) loses 30
  // points, so calm coins no longer look like top picks. Only while not holding (open trades are not affected).
  if (!S.pos) { const sw = hourSwing(); if (sw && sw.pct < 3) { n -= 30; no.push('moves too little (hourly swing ' + sw.pct.toFixed(1) + '%, needs 3%+): −30'); } }
  // chase-conf-v1 (owner Dec 9 9:11 AM CT "just take that perimeter away or lower it on the confidence scale"): the old
  // hard "no chasing" block is now a confidence penalty (5-15 points) that grows with how far the run-up goes past the
  // limit. No penalty while the coin is still 10%+ under its 6-hour high (bouncing back). Env CHASE_CONF=off = old block.
  if (!S.pos && CHASE_CONF) { const cp = chasePen(price, info); if (cp.pen) { n -= cp.pen; no.push(cp.why + ': −' + cp.pen); } }
  // confrisk-v1 (owner Dec 11 5:10 PM CT "Yes" to: -15 for liquidity under $100K, -10 for buying 25%+ under the 24h high,
  // -10 for market score under 40; buy bar unchanged). 84 real trades: liq<$100K -6%/trade, 25%+ under 24h high -4.1%,
  // market <40 -5.0%; replay cut 6 of 41 80+ buys (-$7.70), better in both halves. Only while not holding. Env CONFRISK=off reverts.
  if (!S.pos && CONFRISK) {
    if (Number.isFinite(info?.liq) && info.liq < 1e5) { n -= 15; no.push('liquidity under $100K: −15'); }
    { const h = high24(); if (h && price && (1 - price / h) >= 0.25) { n -= 10; no.push(Math.round((1 - price / h) * 100) + '% under the 24h high: −10'); } }
    if (S.market && !S.market.unknown && Number.isFinite(S.market.up1h) && S.market.up1h * 100 < 40) { n -= 10; no.push('market score ' + Math.round(S.market.up1h * 100) + ' (under 40): −10'); }
  }
  const old = n, DA = demandAdj(info?.dem, now()), adj = DA.adj; n += DA.pts; yes.push(...DA.yes); no.push(...DA.no);
  adj.net = n - old;
  n = Math.max(0, n);
  // Owner (Dec 3 6:13 PM CT, "Yes to all"): the +20 for a clean rug check should not count as opportunity (rug safety is
  // already a hard gate). SHADOW: scoreNoRug is recorded beside the funded score. The plan to switch funded buys to it after
  // ~20 buys was RETIRED Dec 4 (owner-approved audit: 62.5 normalized picks exactly the same moments as V1 70). The field stays.
  // ChatGPT (6:20 PM): don't just subtract 20 and keep 70. Normalize the opportunity points (max 80 once rug points are
  // gone) back to 0-100. Today's funded bar (70 incl. 20 rug points = 50 of 80 opportunity points) equals 62.5 normalized.
  const noRug = Math.max(0, n - (red ? 0 : 20)), noRugNorm = Math.round(noRug / 80 * 100);
  return {score: n, scoreOld: Math.max(0, old), adj, scoreNoRug: noRugNorm, scoreNoRugRaw: noRug, why: yes.join(', ') + (no.length ? ' | missing: ' + no.join(', ') : ''), lossPen: lossMin < 30};
}
// Owner (Dec 3, 1:24 PM CT): the "break-even" stop sits 1.5% above the buy price (was 0.5%), so a break-even exit
// covers the swap fees and slippage instead of losing them (5 such exits lost $2.48 before this).
// floor3-v1 (owner Dec 9 5:32 PM CT "yes to both"): profit floor +3% of price (was +1.5%), so after ~1.3% costs and
// ~0.8% fill slippage a floor sale lands near +1% instead of -0.7..+0.6%. Applies to open trades. Env BE_FLOOR_PCT=1.5 reverts.
const BE_FLOOR = 1 + Number(process.env.BE_FLOOR_PCT ?? 3) / 100, BE_LBL = '+' + +((BE_FLOOR - 1) * 100).toFixed(1) + '%';
// ---------- Confidence by timeframe (Dec 3 assignment, EXPERIMENTAL) ----------
// Four separate 0-100 scores: scalp (1m/5m), intraday (5m/15m/1h), day hold (15m/1h/4h), swing (1h/4h/daily).
// A coin can be weak short-term and strong longer-term. These are RESEARCH ONLY: they are recorded and shown, but no
// buy size, stop or sell depends on them until the owner approves timeframe-based rules. Capped at 90: 95-100 is
// reserved for evidence the bot doesn't have yet (validated outcomes per timeframe).
const TF_HOLD = {scalp: '5-30 min', intraday: '30 min-6 h', day: '6-24 h', swing: '1-7 days'};
function pxAgo(mins) { const t = now() - mins * 60e3; let v = null; for (const [ts, x] of S.hist) { if (ts > t) break; v = x; } return v; }
function tfConfidence(price, info) {
  const holdMin = S.pos ? Math.max(1, (now() - S.pos.at) / 60e3) : 0;
  const rugOk = !!info && !(rugFlags(info, holdMin) || (S.pos ? null : chartFlags(price)));
  const mk = () => { let n = 0; const yes = [], no = []; return {add(ok, pts, g, b) { if (ok) { n += pts; yes.push(g); } else if (ok === false) no.push(b); else no.push(b + ' (no data)'); }, out() { return {score: rugOk ? Math.min(90, n) : 0, why: rugOk ? yes.join(', ') + (no.length ? ' | missing: ' + no.join(', ') : '') : 'rug flag: all timeframes 0'}; }}; };
  const r = m => { const a = pxAgo(m); return a ? price / a - 1 : null; };
  const avg = mins => { const xs = S.hist.filter(([t]) => t >= now() - mins * 60e3).map(x => x[1]); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; };
  const nz = noisePct(), liq = info?.liq ?? null, mOk = S.market && !S.market.unknown ? !marketDown() : null;
  const h1 = S.bars?.h1 || [], d1 = S.bars?.d1 || [];
  const b1h = info?.buy1h ?? null, s1h = info?.sell1h ?? null;
  // scalp
  const sc = mk(), r5 = r(5), r1 = r(1);
  sc.add(rugOk, 20, 'rug check clean', 'rug flag');
  sc.add(r5 == null ? null : r5 > 0, 20, 'up over 5 min', 'not up over 5 min');
  sc.add(r1 == null ? null : r1 > 0, 15, 'up over the last minute', 'not up over the last minute');
  sc.add(info ? info.buy5m > info.sell5m : null, 15, 'more buyers than sellers (5 min)', 'more sellers (5 min)');
  sc.add(nz == null ? null : nz >= 1.5 && nz <= 8, 15, 'normal 5-min swing ' + (nz ?? 0).toFixed(1) + '% (room to profit after ~1% costs)', 'swing ' + (nz ?? 0).toFixed(1) + '% (too small to beat costs, or too wild)');
  sc.add(liq == null ? null : liq >= 100000, 15, 'liquidity $100K+ (low price impact)', 'liquidity under $100K');
  // intraday
  const it = mk(), a15 = avg(15), u1 = uptrend1h(price);
  it.add(rugOk, 20, 'rug check clean', 'rug flag');
  it.add(u1 === true, 20, '1h trend up', '1h trend not up');
  it.add(a15 == null ? null : price > a15, 15, 'above its 15-min average', 'under its 15-min average');
  it.add(b1h != null && s1h != null ? b1h > s1h : info ? info.buy5m > info.sell5m : null, 15, 'more buyers than sellers (1 h)', 'more sellers (1 h)');
  const sup = S.levels?.support; it.add(sup ? price >= sup && price <= sup * 1.08 : null, 15, 'near hourly support', 'not near support');
  it.add(mOk, 15, 'market OK', 'market down');
  // day hold (4h bars built from the hourly candles)
  const dy = mk(), h4 = []; for (const [t, h, l, c] of h1) { const kk = Math.floor(t / 1.44e7), b = h4[h4.length - 1]; if (b && b.k === kk) { b.c = c; b.h = Math.max(b.h, h); b.l = Math.min(b.l, l); } else h4.push({k: kk, h, l, c}); }
  const last24 = h1.filter(([t]) => t >= now() - 24 * 3.6e6), hi24 = last24.length ? Math.max(...last24.map(x => x[1])) : null, lo24 = last24.length ? Math.min(...last24.map(x => x[2])) : null;
  dy.add(rugOk, 20, 'rug check clean', 'rug flag');
  dy.add(info?.ch24h != null ? info.ch24h > 0 : null, 20, 'up on the day', 'down on the day');
  dy.add(h4.length >= 3 ? price > h4[h4.length - 2].c : null, 15, 'above the last 4h close', 'under the last 4h close');
  dy.add(hi24 && lo24 ? price > (hi24 + lo24) / 2 : null, 15, 'upper half of its 24h range', 'lower half of its 24h range');
  dy.add(liq == null ? null : liq >= 100000, 15, 'liquidity $100K+', 'liquidity under $100K');
  dy.add(mOk, 15, 'market OK', 'market down');
  // swing
  const sw = mk(), wk = d1.slice(-8), hi7 = wk.length ? Math.max(...wk.map(x => x[1])) : null;
  const dsup = [...(S.levels?.lines || [])].reverse().find(x => x.v <= price * 1.005 && /daily|weekly/.test(x.src) && x.touches >= 2);
  sw.add(rugOk, 20, 'rug check clean', 'rug flag');
  sw.add(d1.length >= 8 ? price > d1[d1.length - 8][3] : null, 20, 'higher than a week ago', 'lower than a week ago');
  sw.add(dsup ? price <= dsup.v * 1.15 : null, 15, 'within 15% of daily/weekly support', 'far above (or no) daily/weekly support');
  sw.add(liq == null ? null : liq >= 250000, 15, 'liquidity $250K+', 'liquidity under $250K');
  sw.add(d1.length ? d1.length >= 14 : null, 15, d1.length + ' days of history', 'under 14 days of history');
  sw.add(hi7 ? price >= hi7 * 0.65 : null, 15, 'not in free fall (within 35% of the 7-day high)', 'over 35% under its 7-day high');
  const out = {scalp: sc.out(), intraday: it.out(), day: dy.out(), swing: sw.out()};
  const best = Object.entries(out).sort((a, b) => b[1].score - a[1].score)[0][0];
  return {at: now(), experimental: true, best, bestHold: TF_HOLD[best], ...Object.fromEntries(Object.entries(out).map(([kk, v]) => [kk, v.score])), why: Object.fromEntries(Object.entries(out).map(([kk, v]) => [kk, v.why]))};
}
// ---------- Confidence v2 (owner + ChatGPT review, Dec 3 1:45 PM CT) ----------
// Four separate measurements instead of one number:
//   SAFETY      pass/fail gate (rug, liquidity, freeze). Never adds points.
//   RELIABILITY 0-100: how fresh and complete the data is. Missing data is "unknown", never "bad".
//   OPPORTUNITY 0-100 per timeframe: only from indicators that have data (needs 60% of them to score).
//               Rewards trends that PERSIST over several completed bars, not one green candle; penalises chasing.
//   EXECUTION   0-100: can it be traded cheaply (liquidity, our recent fills, swing vs ~1.2% round-trip cost).
// plus REWARD/RISK per timeframe (target minus costs over stop plus costs). It is NOT a probability or an expected
// return: win rates per timeframe aren't measured yet. Overall = opportunity scaled by reliability and execution,
// capped at 90 (95-100 waits for calibrated outcomes). No tie preference for shorter trades.
// STATUS: for open trades HOLD / ADD? / WATCH / PROTECT / REDUCE? / SELL? needs the drop to LAST several minutes.
// DISPLAY + SHADOW ONLY for now: it moves no money. What it would have done is saved with each closed trade.
const C2_W = {scalp: 1, intraday: 1, day: 1, swing: 1}, RT_COST = 1.2;
function confV2(price, info) {
  const holdMin = S.pos ? Math.max(1, (now() - S.pos.at) / 60e3) : 0;
  const flags = info ? (rugFlags(info, holdMin) || (S.pos ? null : chartFlags(price))) : null;
  const safe = !!info && !flags && (info.liq ?? 0) >= 15000 && info.freezeOff !== false;
  // reliability
  let rel = 0; const relWhy = [];
  const pAge = now() - (S.priceAt || 0); if (pAge < 30e3) rel += 25; else relWhy.push('price ' + Math.round(pAge / 1e3) + ' s old');
  const iAge = now() - (infoAt || 0); if (info && iAge < 90e3) rel += 20; else relWhy.push('coin info old or missing');
  const tick0 = S.hist[0]?.[0]; if (tick0 && now() - tick0 >= 60 * 60e3) rel += 20; else relWhy.push('under 1 h of live prices');
  if (S.bars && now() - S.bars.at < 2 * 3.6e6) rel += 20; else relWhy.push('hourly/daily candles not loaded');
  if (S.market && !S.market.unknown) rel += 15; else relWhy.push('no market reading');
  // helpers (completed bars only)
  const done = (rows, ms) => rows.filter(r => r[0] + ms <= now());
  const h1 = done(S.bars?.h1 || [], 3.6e6), d1 = done(S.bars?.d1 || [], 864e5);
  const h4 = []; for (const [t, h, l, c] of h1) { const kk = Math.floor(t / 1.44e7), b = h4[h4.length - 1]; if (b && b.k === kk) { b.c = c; b.h = Math.max(b.h, h); b.l = Math.min(b.l, l); b.n++; } else h4.push({k: kk, h, l, c, n: 1}); }
  const h4d = h4.filter(b => b.n === 4);
  const mins = []; for (let m = 10; m >= 0; m--) mins.push(pxAgo(m));
  const ups = mins.slice(1).map((v, i) => mins[i] && v ? v > mins[i] : null).filter(x => x != null);
  const a15 = (() => { const xs = S.hist.filter(([t]) => t >= now() - 15 * 60e3).map(x => x[1]); return xs.length >= 5 ? xs.reduce((a, b) => a + b, 0) / xs.length : null; })();
  const nz = noisePct(), mOk = S.market && !S.market.unknown ? !marketDown() : null;
  const b1h = info?.buy1h ?? null, s1h = info?.sell1h ?? null, sup = S.levels?.support;
  const r5 = pxAgo(5) ? (price / pxAgo(5) - 1) * 100 : null;
  const score = items => { let got = 0, avail = 0, tot = 0; const yes = [], no = [], unk = []; for (const [ok, w, g, b] of items) { tot += w; if (ok == null) { unk.push(b); continue; } avail += w; if (ok) { got += w; yes.push(g); } else no.push(b); }
    const cov = avail / tot; return {opp: cov >= 0.6 ? Math.round(100 * got / avail) : null, cov: Math.round(cov * 100), why: yes.join(', ') + (no.length ? ' | against: ' + no.join(', ') : '') + (unk.length ? ' | no data: ' + unk.join(', ') : '')}; };
  const tf = {
    scalp: score([
      [ups.length >= 6 ? ups.filter(Boolean).length / ups.length >= 0.6 : null, 25, 'rising in most of the last 10 minutes', 'not rising steadily (1-min)'],
      [r5 == null || nz == null ? null : r5 > 0 && r5 < 2 * nz, 20, 'up over 5 min without chasing', r5 > 0 ? 'already jumped (late entry risk)' : 'not up over 5 min'],
      [info ? info.buy5m > info.sell5m : null, 25, 'more buyers (5 min)', 'more sellers (5 min)'],
      [a15 == null ? null : price > a15, 15, 'above 15-min average', 'under 15-min average'],
      [nz == null ? null : nz >= 3 * RT_COST / 2, 15, 'swing big enough to beat costs', 'swing too small for costs']]),
    intraday: score([
      [(() => { const u = uptrend1h(price); return typeof u === 'string' && /Collecting/.test(u) ? null : u === true; })(), 25, '1 h trend up', '1 h trend not up'],
      [b1h != null && s1h != null ? b1h > s1h : null, 20, 'more buyers (1 h)', 'more sellers (1 h)'],
      [sup ? price >= sup && price <= sup * 1.08 : null, 20, 'near hourly support', 'not near support'],
      [a15 == null ? null : price > a15, 15, 'above 15-min average', 'under 15-min average'],
      [mOk, 20, 'market OK', 'market down']]),
    day: score([
      [info?.ch24h != null ? info.ch24h > 0 : null, 20, 'up on the day', 'down on the day'],
      [h4d.length >= 2 ? price > h4d[h4d.length - 1].c : null, 20, 'above last completed 4 h close', 'under last 4 h close'],
      [h1.length >= 24 ? (() => { const l = h1.slice(-24); const hi = Math.max(...l.map(x => x[1])), lo = Math.min(...l.map(x => x[2])); return price > (hi + lo) / 2; })() : null, 15, 'upper half of 24 h range', 'lower half of 24 h range'],
      [h4d.length >= 3 ? h4d[h4d.length - 1].l > h4d[h4d.length - 2].l && h4d[h4d.length - 2].l > h4d[h4d.length - 3].l : null, 20, 'higher lows on 4 h', 'no higher lows on 4 h'],
      [mOk, 25, 'market OK', 'market down']]),
    swing: score([
      [d1.length >= 8 ? price > d1[d1.length - 7][3] : null, 25, 'higher than a week ago', 'lower than a week ago'],
      [(() => { const ds = [...(S.levels?.lines || [])].reverse().find(x => x.v <= price * 1.005 && /daily|weekly/.test(x.src) && x.touches >= 2); return S.levels ? !!ds && price <= ds.v * 1.15 : null; })(), 20, 'near daily/weekly support', 'far from daily/weekly support'],
      [d1.length ? d1.length >= 14 : null, 15, d1.length + ' days of history', 'under 14 days of history'],
      [d1.length >= 7 ? price >= Math.max(...d1.slice(-7).map(x => x[1])) * 0.65 : null, 20, 'within 35% of 7-day high', 'over 35% under 7-day high'],
      [d1.length >= 4 ? d1[d1.length - 1][3] > d1[d1.length - 2][3] && d1[d1.length - 2][3] > d1[d1.length - 3][3] : null, 20, '3 rising daily closes', 'daily closes not rising']])};
  // execution
  let ex = 0; const exWhy = []; const liq = info?.liq ?? 0;
  ex += liq >= 250000 ? 40 : liq >= 100000 ? 30 : liq >= 40000 ? 15 : 0; exWhy.push('liquidity ' + k(liq));
  const fills = (S.execLog || []).slice(0, 5).map(x => x.fillVsDecisionPct).filter(Number.isFinite).map(Math.abs);
  const fAvg = fills.length ? fills.reduce((a, b) => a + b, 0) / fills.length : null; ex += fAvg == null ? 15 : fAvg < 1 ? 30 : fAvg < 3 ? 15 : 0; exWhy.push(fAvg == null ? 'no recent fills' : 'recent fills ' + fAvg.toFixed(1) + '% off');
  ex += nz == null ? 15 : nz >= 3 * RT_COST / 2 ? 30 : 10;
  // reward/risk and overall per class
  const out = {};
  for (const cls of Object.keys(tf)) {
    const rg = barRange(cls), m = VP[cls], stopP = rg ? Math.min(10, Math.max(3, m.stop * rg)) : null;
    let tgt = rg ? Math.min(15, Math.max(8, m.tp * rg)) : null; const res = S.levels?.resistance; if (tgt && res && res > price) tgt = Math.min(tgt, (res / price - 1) * 100);
    const rr = stopP && tgt ? Math.round((tgt - RT_COST) / (stopP + RT_COST) * 100) / 100 : null;
    const o = tf[cls].opp; let ov = o == null ? null : o * (0.5 + 0.5 * rel / 100) * (0.7 + 0.3 * ex / 100) * (rr != null && rr < 1 ? 0.8 : 1);
    if (!safe && ov != null) ov = 0;
    out[cls] = {opp: o, cov: tf[cls].cov, rr, stopPct: stopP && Math.round(stopP * 10) / 10, targetPct: tgt && Math.round(tgt * 10) / 10, overall: ov == null ? null : Math.min(90, Math.round(ov)), why: tf[cls].why};
  }
  const ranked = Object.entries(out).filter(([, v]) => v.overall != null).sort((a, b) => b[1].overall - a[1].overall || (b[1].rr ?? 0) - (a[1].rr ?? 0));
  const best = ranked[0]?.[0] || null;
  const cls = S.pos?.thesis?.cls || (S.pos ? 'intraday' : best), cur = cls ? out[cls]?.overall : null;
  // trail and status
  const tr = S.c2Trail ||= []; if (cur != null && (!tr.length || now() - tr[tr.length - 1][0] >= 60e3)) { tr.push([now(), cur, cls]); if (tr.length > 60) tr.shift(); }
  let status;
  if (!safe) status = 'UNSAFE';
  else if (rel < 40 || cur == null) status = 'DATA LOADING';
  else if (!S.pos) status = cur >= 70 ? 'IN THE HUNT' : cur >= 50 ? 'WATCH' : 'WEAK';
  else {
    const since = tr.filter(([t, , c]) => t >= S.pos.at && c === cls), peak = since.length ? Math.max(...since.map(x => x[1])) : cur;
    const lastN = n => since.slice(-n), held = (n, d) => lastN(n).length === n && lastN(n).every(x => peak - x[1] >= d);
    const rising = since.length >= 16 && cur >= since[since.length - 16][1] + 5;
    status = held(10, 30) && cur < 40 ? 'SELL?' : held(5, 25) ? 'REDUCE?' : held(3, 15) ? 'PROTECT' : held(2, 10) ? 'WATCH' : rising && cur >= 75 ? 'ADD?' : 'HOLD';
    const p = S.pos, sh = p.shadow ||= [];
    if (!sh.length || sh[sh.length - 1].status !== status) { sh.push({at: now(), status, score: cur, price, pnlPct: Math.round((price / p.entry - 1) * 1000) / 10}); if (sh.length > 40) sh.shift(); decide('v2_status', {status, score: cur, cls, price}); }
  }
  return {at: now(), v: 2, safe, safeWhy: flags ? flags.join('; ') : !info ? 'no coin data' : null, reliability: rel, relWhy, execution: ex, exWhy, tf: out, best, cls, score: cur, status, displayOnly: true};
}
// Confidence V3: PROSPECTIVE SHADOW TEST (owner OK, Dec 3 7:51 PM CT). Research weights from ChatGPT, not tuned:
// net opportunity after ~3% costs 25 · entry price quality 20 · volatility/stop fit 20 · trend or recovery 15 ·
// relative strength 10 · participation 10. Safety (rug) and the stop-fit cap are gates, never points. It never buys or
// sells: it records "V3 would buy here" moments and settles them (+10% first / -5% first / 6 h), like the skip tracker,
// so its live record can be compared with the funded score on the same coins and times.
function confV3(price, info) {
  const sw = hourSwing(); if (!sw) return {score: null, why: 'no hourly swing yet'};
  const s = sw.pct, cl = (v, a, b) => Math.max(a, Math.min(b, v));
  if (s * 1.5 > 10) return {score: 0, gate: 'swing too big for the -10% stop', swing: s};
  const xs = S.hist.filter(([t]) => t >= now() - 4 * 3.6e6).map(x => x[1]), avg = xs.length >= 30 ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  const ext4 = avg ? (price / avg - 1) * 100 : 0, ch1h = info?.ch1h ?? 0;
  const lowOf = k => { const h = S.hist.filter(([t]) => t > now() - (k + 1) * 3.6e6 && t <= now() - k * 3.6e6).map(x => x[1]); return h.length >= 5 ? Math.min(...h) : null; };
  const L = [lowOf(0), lowOf(1), lowOf(2)], higherLows = L.every(v => v != null) && L[0] > L[1] && L[1] > L[2];
  const ago = m => { const h = S.hist.filter(([t]) => t <= now() - m * 60e3); return h.length ? h[h.length - 1][1] : null; };
  const a5 = ago(5), a10 = ago(10), turning = a5 != null && a10 != null && price > a5 && a5 >= a10;
  const trend = uptrend1h(price) === true, buying = info?.buy5m > info?.sell5m, volUp = info?.buy1h != null && info?.sell1h != null && info.buy1h > info.sell1h;
  const rel = S.market && !S.market.unknown && Number.isFinite(S.market.med1h) ? ch1h - S.market.med1h : null;
  const P = {};
  P.netOpp = 25 * cl((2 * s - 3) / 8, 0, 1);
  P.entry = cl(20 - cl((ext4 - 1) * 5, 0, 12) - cl((ch1h / s - 0.3) * 20, 0, 8) + (higherLows ? 0 : -3), 0, 20);
  P.vol = s < 3 ? 20 * cl((s - 1.5) / 1.5, 0, 1) : s <= 6 ? 20 : 20 * cl((6.67 - s) / 0.67, 0, 1);
  const mom = trend && (buying || volUp), rec = ext4 < -3 && turning;
  P.structure = mom || (rec && higherLows) ? 15 : rec || trend ? 7 : 0;
  P.relStr = rel == null ? 5 : cl(5 + rel * 1.5, 0, 10);
  P.particip = (volUp ? 5 : 0) + (buying ? 5 : 0);
  const score = Math.round(Object.values(P).reduce((a, b) => a + b, 0));
  return {score, type: mom ? 'momentum' : rec ? 'recovery' : 'other', swing: Math.round(s * 100) / 100, ext4: Math.round(ext4 * 10) / 10, parts: Object.fromEntries(Object.entries(P).map(([k, v]) => [k, Math.round(v * 10) / 10])), at: now()};
}
// Opportunity classifier v1 (Dec 3 9 PM, ChatGPT 8:35 PM #14). Separate from the frozen V3 score: it only NAMES the setup
// (what kind of opportunity this is), it never changes a score or a buy. Type is separate from holding time.
// Checked in order; the first match wins. "unclassified" means the evidence doesn't fit any type.
const OPP_VERSION = 'opp-v1';
function classifyOpp(price, info) {
  const h = S.hist.filter(([t]) => t >= now() - 4 * 3.6e6).map(x => x[1]); if (h.length < 30) return {type: 'unclassified', why: 'not enough price history yet', v: OPP_VERSION};
  const avg = h.reduce((a, b) => a + b, 0) / h.length, ext4 = (price / avg - 1) * 100, hi4 = Math.max(...h.slice(0, -12)), lo4 = Math.min(...h);
  const sw = hourSwing()?.pct ?? null, ch1h = info?.ch1h ?? 0, ch24h = info?.ch24h ?? 0, trend = uptrend1h(price) === true;
  const lowOf = k => { const x = S.hist.filter(([t]) => t > now() - (k + 1) * 3.6e6 && t <= now() - k * 3.6e6).map(x => x[1]); return x.length >= 5 ? Math.min(...x) : null; };
  const L = [lowOf(0), lowOf(1), lowOf(2)], higherLows = L.every(v => v != null) && L[0] > L[1] && L[1] > L[2];
  const ago = m => { const x = S.hist.filter(([t]) => t <= now() - m * 60e3); return x.length ? x[x.length - 1][1] : null; };
  const a5 = ago(5), a15 = ago(15), turning = a5 != null && a15 != null && price > a5 && a5 >= a15 * 0.998;
  const buyers1h = info?.buy1h != null && info?.sell1h ? info.buy1h / info.sell1h : null;
  const rel = S.market && !S.market.unknown && Number.isFinite(S.market.med1h) ? ch1h - S.market.med1h : null;
  const T = (type, why) => ({type, why, v: OPP_VERSION, ext4: Math.round(ext4 * 10) / 10, swing: sw, at: now()});
  if (price > hi4 * 1.005 && (buyers1h ?? 1) >= 1) return T('breakout', 'price above its 4-hour high with buyers in control');
  if (trend && higherLows && ext4 > 0 && ext4 < 4) return T('trend continuation', '1-hour uptrend, higher lows, not stretched (' + ext4.toFixed(1) + '% over the 4-h average)');
  if (higherLows && ext4 <= 0 && ext4 > -4 && turning) return T('pullback continuation', 'higher lows; pulled back to/below the 4-h average and turning up');
  if (ch24h <= -10 && turning && price > lo4 * 1.02) return T('reversal', 'down ' + ch24h.toFixed(0) + '% on the day, turning up off the low');
  if (ext4 <= -3 && turning) return T('support recovery', 'dipped ' + ext4.toFixed(1) + '% under the 4-h average and turning up');
  if (rel != null && rel >= 2) return T('relative strength', 'up ' + rel.toFixed(1) + '% more than the typical coin this hour');
  if (buyers1h != null && buyers1h >= 1.5 && Math.abs(ch1h) < 1.5) return T('accumulation', 'buying ' + buyers1h.toFixed(1) + 'x selling while price is flat');
  if (sw != null && Math.abs(ext4) < 1.5 && (hi4 / lo4 - 1) * 100 < 3 * sw) return T('range', 'moving sideways inside its normal swing');
  return T('unclassified', 'no clear setup');
}
// Opportunity classifier v2 (Dec 3 9:25 PM, ChatGPT 9:05 PM #22-33). RECORD ONLY, separate from opp-v1 and the frozen V3.
// Several labels can apply at once (primary + supporting + conflicting), each with its reason, measured in units of the
// coin's own normal hourly swing ("vol") so a 2% move means more on a calm coin than on a wild one. Uses only data
// available now (no future candles). Classification is not confidence and gives no points.
const OPP2_VERSION = 'opp-v2';
function classifyOpp2(price, info) {
  const H = S.hist.filter(([t]) => t >= now() - 4 * 3.6e6); const span = H.length ? (now() - H[0][0]) / 3.6e6 : 0;
  if (H.length < 60 || span < 2) return {v: OPP2_VERSION, primary: 'insufficient evidence', labels: [], conflicts: [], why: 'only ' + span.toFixed(1) + ' h of price history (needs 2 h)', at: now()};
  const vol = Math.max(0.5, hourSwing()?.pct ?? 3), at = m => { const x = H.filter(([t]) => t <= now() - m * 60e3); return x.length ? x[x.length - 1][1] : H[0][1]; };
  const blocks = []; for (let k = 7; k >= 0; k--) { const xs = H.filter(([t]) => t > now() - (k + 1) * 30 * 60e3 && t <= now() - k * 30 * 60e3).map(x => x[1]); if (xs.length >= 5) blocks.push({hi: Math.max(...xs), lo: Math.min(...xs)}); }
  let HH = 0, HL = 0, LH = 0, LL = 0; for (let i = Math.max(1, blocks.length - 4); i < blocks.length; i++) { const a = blocks[i - 1], b = blocks[i]; if (b.hi > a.hi) HH++; else LH++; if (b.lo > a.lo) HL++; else LL++; }
  const ps = H.map(x => x[1]), hi4 = Math.max(...ps), lo4 = Math.min(...ps), older = H.filter(([t]) => t <= now() - 15 * 60e3).map(x => x[1]), hiOld = older.length ? Math.max(...older) : hi4;
  const pct = (a, b) => (a / b - 1) * 100, inVol = v => v / vol;
  const sup = S.levels?.support, res = S.levels?.resistance;
  const dSup = sup ? inVol(pct(price, sup)) : null, dRes = res && res > price ? inVol(pct(res, price)) : null, rangePos = hi4 > lo4 ? (price - lo4) / (hi4 - lo4) : 0.5;
  const ch1h = pct(price, at(60)), ch15 = pct(price, at(15)), ch4h = pct(price, H[0][1]);
  const lastH = H.filter(([t]) => t > now() - 3.6e6).map(x => x[1]), rng1h = pct(Math.max(...lastH), Math.min(...lastH)), compression = rng1h / vol;
  let path = 0; { let prev = null; for (let m = 60; m >= 0; m -= 2) { const v = at(m); if (prev) path += Math.abs(pct(v, prev)); prev = v; } } const eff = path > 0 ? ch1h / path : 0;
  const b5 = info?.buy5m != null && info?.sell5m ? info.buy5m / info.sell5m : null, b1 = info?.buy1h != null && info?.sell1h ? info.buy1h / info.sell1h : null;
  const rel = S.market && !S.market.unknown && Number.isFinite(S.market.med1h) && info?.ch1h != null ? inVol(info.ch1h - S.market.med1h) : null;
  const turning = at(2) <= price && at(5) <= at(2) * 1.001 && ch15 > -0.2 * vol, ch24 = info?.ch24h ?? null;
  const L = [], C = [], add = (arr, label, why) => arr.push({label, why});
  if (price > hiOld * 1.003 && (b1 ?? 1) >= 1) add(L, 'breakout', 'above the earlier 4-h high (' + pct(price, hiOld).toFixed(1) + '%) with buyers >= sellers');
  if (price <= hiOld * 1.003 && price >= hiOld * (1 - 0.5 * vol / 100) && Math.max(...lastH) > hiOld * (1 + 0.5 * vol / 100)) add(L, 'breakout retest', 'broke the 4-h high this hour and came back to it');
  if (HH >= 2 && HL >= 2 && eff > 0.3) add(L, 'trend continuation', HH + ' higher highs and ' + HL + ' higher lows in 2 h; steady path (efficiency ' + eff.toFixed(2) + ')');
  if (HL >= 2 && inVol(pct(Math.max(...lastH), price)) >= 0.4 && inVol(pct(Math.max(...lastH), price)) <= 1.5 && turning) add(L, 'pullback continuation', 'higher lows; ' + inVol(pct(Math.max(...lastH), price)).toFixed(1) + ' swings under the 1-h high and turning up');
  if (dSup != null && dSup >= 0 && dSup <= 1 && turning) add(L, 'support recovery', dSup.toFixed(1) + ' swings above support and turning up');
  if (ch24 != null && ch24 <= -10 && HL >= 1 && turning) add(L, 'reversal', 'down ' + ch24.toFixed(0) + '% on the day, a higher low and turning up');
  if (Math.abs(inVol(ch4h)) < 1 && rangePos > 0.15 && rangePos < 0.85 && compression >= 0.6) add(L, 'range', 'sideways for 4 h, at ' + Math.round(rangePos * 100) + '% of the range');
  if (b1 != null && b1 >= 1.5 && Math.abs(inVol(ch1h)) < 0.5) add(L, 'accumulation', 'buying ' + b1.toFixed(1) + 'x selling (1 h) while price is flat');
  if (rel != null && rel >= 1) add(L, 'relative strength', rel.toFixed(1) + ' swings better than the typical coin this hour');
  if (compression < 0.6) add(L, 'compression', 'last hour moved only ' + rng1h.toFixed(1) + '% (' + Math.round(compression * 100) + '% of its normal swing)');
  if (inVol(ch1h) > 2 && b5 != null && b5 < 1) add(C, 'exhausted movement', 'up ' + ch1h.toFixed(1) + '% in 1 h but sellers lead now');
  if ((LH >= 2 && LL >= 2) || (dSup != null && dSup < -0.3) || (b1 != null && b1 < 0.7)) add(C, 'deterioration', [LH >= 2 && LL >= 2 ? LH + ' lower highs, ' + LL + ' lower lows' : null, dSup != null && dSup < -0.3 ? 'below support' : null, b1 != null && b1 < 0.7 ? 'sellers ' + (1 / b1).toFixed(1) + 'x buyers' : null].filter(Boolean).join('; '));
  const order = ['breakout', 'breakout retest', 'trend continuation', 'pullback continuation', 'support recovery', 'reversal', 'accumulation', 'relative strength', 'compression', 'range'];
  L.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
  const missing = [b1 == null ? 'no buy/sell counts' : null, sup == null ? 'no support level' : null, rel == null ? 'no market reading' : null].filter(Boolean);
  const primary = L.length ? L[0].label : C.length ? C[0].label : 'no opportunity';
  const why = L.length ? L[0].why : C.length ? C[0].why : 'enough data, but no structure, location or participation pattern stands out' + (missing.length ? ' (missing: ' + missing.join(', ') + ')' : '');
  return {v: OPP2_VERSION, primary, why, labels: L, conflicts: C, reliability: missing.length ? (missing.length >= 2 ? 'low' : 'medium') : 'high', missing,
    f: {vol: +vol.toFixed(2), HH, HL, LH, LL, dSup: dSup == null ? null : +dSup.toFixed(2), dRes: dRes == null ? null : +dRes.toFixed(2), rangePos: +rangePos.toFixed(2), ch1hVol: +inVol(ch1h).toFixed(2), compression: +compression.toFixed(2), eff: +eff.toFixed(2), b5: b5 == null ? null : +b5.toFixed(2), b1: b1 == null ? null : +b1.toFixed(2), relVol: rel == null ? null : +rel.toFixed(2)}, at: now()};
}
// ---- Forward exit shadow xs-v1 (Dec 3 9:15 PM, ChatGPT 9:05 PM #16-21). NO MONEY. ----
// At every funded buy, six frozen exit policies each get their own paper copy of the SAME position (same entry price, same
// size). Each one runs on the same live prices from then on, with its own high, lock, partial sale, stop and costs, and keeps
// running after the funded trade closes (up to 24 h, then marked "open at horizon"). Only information available at each
// moment is used. Costs are MODELED (not quoted, so Jupiter isn't asked for extra quotes): 1.5% per sale + $0.002 network,
// calibrated to the ~3% round trip measured on funded trades. The result per entry: each policy's net minus J's net.
// Frozen: changing a policy means a new version (xs-v2), never editing these.
// policies, costs and the step function now live in bot/xs.mjs (moved unchanged, Dec 4)
function xsInit(p) {
  const vp = p.vp || {}, base = {entry: p.entry, size: p.cost, stop: p.stopFloor || p.entry * 0.9, arm: vp.arm ?? 8, tp1: vp.tp1 ?? 15, hr: hourSwing()?.pct ?? null, cls: p.thesis?.cls || 'intraday'};
  const pol = xsNewPol(base);
  const id = now() + ':' + MINT.slice(0, 6); p.xsId = id; (S.xsOpen ||= []).push({id, v: XS_VERSION, at: now(), lateStart: now() - (p.at || now()) > 2 * 60e3, posAt: p.at || null, mint: MINT, coin: cfg.coinName, real: !!live, ...base, pol, fundedDone: false});
}
function xsStep(xs, price, prev) { xsStepPure(xs, price, prev, S.c2?.score ?? null, now()); }
function xsTick(price, prev) {
  const L = S.xsOpen ||= [];
  for (const xs of L) { if (xs.closed) continue; xsStep(xs, price, prev);
    const all = Object.values(xs.pol).every(x => x.done);
    if ((all && (xs.fundedDone || S.pos?.xsId !== xs.id)) || now() - xs.at > XS_HORIZON) { xs.closed = true; xs.endAt = now();
      for (const x of Object.values(xs.pol)) { x.net = x.out + (x.done ? 0 : x.qty * price * (1 - XS_COST) - XS_NET) - xs.size; x.openAtHorizon = !x.done; }
      const j = xs.pol.J.net; xs.diffVsJ = Object.fromEntries(Object.entries(xs.pol).map(([k, x]) => [k, Math.round((x.net - j) * 1000) / 1000]));
      decide('xs_result', {v: xs.v, entryAt: xs.at, entry: xs.entry, size: xs.size, nets: Object.fromEntries(Object.entries(xs.pol).map(([k, x]) => [k, Math.round(x.net * 1000) / 1000])), diffVsJ: xs.diffVsJ, funded: xs.fundedPnl ?? null});
      S.xsLog = [...(S.xsLog || []), {v: xs.v, lateStart: !!xs.lateStart, coin: xs.coin, mint: xs.mint, at: xs.at, endAt: xs.endAt, entry: xs.entry, size: xs.size, cls: xs.cls, hr: xs.hr, funded: xs.fundedPnl ?? null,
        pol: Object.fromEntries(Object.entries(xs.pol).map(([k, x]) => [k, {net: Math.round(x.net * 1000) / 1000, sales: x.sales, costs: Math.round(x.costs * 1000) / 1000, why: x.why, exitPx: x.exitPx ?? null, open: x.openAtHorizon}])), diffVsJ: xs.diffVsJ}].slice(-100); } }
  S.xsOpen = L.filter(x => !x.closed);
}
// Comparison log (cmp-v1, owner-approved Dec 4): one record per coin every 60 min while not holding, with V1, V1 without
// rug points, V2, V3, timeframe confidence and the setup label at the SAME moment, plus whether the funded rules allowed a
// buy. Every record is then scored the same way (bot/xs.mjs): horizons 15 min-24 h, +10/-5 race, and the six frozen exit
// policies (J = the live exit plan). Funded buys get a record too (funded: true). Record only: never buys or sells.
function cmpPlan(price) {
  const cls = S.tfConf?.best || 'intraday', rg = barRange(cls) ?? barRange('intraday'); if (!rg) return null; const m = VP[cls] || VP.intraday;
  return {cls, range: Math.round(rg * 100) / 100, stopPct: Math.min(10, Math.max(3, m.stop * rg)), arm: Math.min(8, Math.max(4, m.arm * rg)), tp1: Math.min(15, Math.max(8, m.tp * rg)), hr: hourSwing()?.pct ?? null};
}
function cmpRecord(price, info, why, funded = false) {
  const O = S.cmpOpen ||= [], last = S.cmpLastAt || 0;
  if (!funded && now() - last < CMP_EVERY) return;
  let plan = cmpPlan(price); if (!plan || !(price > 0)) return;
  // Dec 4 (sim vs live): a funded record uses the LIVE position's own stop and lock levels and its real fill price
  // (which already contains the buy-side cost), so paper and live can be compared trade by trade.
  if (funded && S.pos?.entry > 0) { const p = S.pos; plan = {...plan, live: true, effEntry: true, stopPct: p.stopFloor > 0 && p.stopFloor < p.entry ? Math.round((1 - p.stopFloor / p.entry) * 1e4) / 100 : plan.stopPct, arm: p.vp?.arm ?? plan.arm, tp1: p.vp?.tp1 ?? plan.tp1}; }
  const c2 = S.c2 || {}, tf = S.tfConf || {};
  const scores = {v1: S.confidence ?? null, v1Old: S.confOld ?? null, adj: S.confAdj ?? null, up6h: (() => { const u = aboveLow6h(price); return u == null ? null : Math.round(u * 10) / 10; })(), lateBlock: (aboveLow6h(price) ?? 0) >= 25, v1NoRug: S.confNoRug ?? null, v2: c2.score ?? null, v2best: c2.best ?? null, v3: S.v3?.score ?? null, v3type: S.v3?.type ?? null,
    tfBest: tf.best ?? null, tf: tf.best ? tf[tf.best] ?? null : null, opp2: S.opp2?.primary ?? null, market: S.market && !S.market.unknown ? Math.round(S.market.up1h * 100) : null};
  const r = cmpNew({t: now(), price, plan, scores, meta: {coin: cfg.coinName, mint: MINT, src: 'bot', dem: info?.dem ? {...info.dem, ageS: Math.round((now() - info.dem.at) / 1000)} : null}});
  r.blocked = funded ? null : why ? why.split(/[(:0-9$]/)[0].trim().slice(0, 60) : 'none (all buy checks passed)'; r.funded = funded;
  O.push(r); S.cmpLastAt = now();
}
function cmpTick(price, prev) {
  const O = S.cmpOpen ||= [], conf = S.c2?.score ?? null;
  for (const r of O) if (cmpStep(r, price, prev, conf, now())) { const c = cmpCompact(r); (S.cmpLog ||= []).push(c); decide('cmp_result', c); }
  S.cmpOpen = O.filter(r => !r.done);
  if (S.cmpLog) S.cmpLog = S.cmpLog.filter(r => now() - r.at < 2 * 864e5).slice(-24); // archived hourly to GitHub (research-archive), so nothing is lost
}
function v3Shadow(price, info) {
  const V = S.v3Log ||= [];
  for (const r of V) { if (r.done) continue; r.max = Math.max(r.max, price); r.min = Math.min(r.min, price);
    if (!r.first && price >= r.price * 1.10) r.first = 'up10'; else if (!r.first && price <= r.price * 0.95) r.first = 'down5';
    if (r.first || now() - r.at > 6 * 3.6e6) { r.done = true; r.endPct = Math.round((price / r.price - 1) * 1000) / 10; r.result = r.first === 'up10' ? 'win' : r.first === 'down5' ? 'loss' : 'flat'; decide('v3_shadow_result', {at: r.at, score: r.score, type: r.type, result: r.result, endPct: r.endPct}); } }
  const v = S.v3, safe = info && !rugFlags(info, 0) && !chartFlags(price);
  if (v?.score >= 70 && safe && !S.pos) { const last = V[V.length - 1];
    if (!last || now() - last.at >= 30 * 60e3) { V.push({at: now(), price, score: v.score, type: v.type, opp: S.opp?.type ?? null, opp2: S.opp2?.primary ?? null, opp2labels: (S.opp2?.labels || []).map(x => x.label), opp2conf: (S.opp2?.conflicts || []).map(x => x.label), parts: v.parts, funded: S.confidence, fundedNoRug: S.confNoRug, max: price, min: price, done: false}); decide('v3_shadow_buy', {score: v.score, type: v.type, price}); } }
  S.v3Log = V.filter(r => !r.done || now() - r.at < 72 * 3.6e6).slice(-60);
}
// Rejected-buy tracker (ChatGPT follow-up, Dec 3 1:55 PM CT; record only). Every 30 min while a coin is blocked from
// buying (and whenever the block reason changes) the bot notes the price and why. Then it watches: did the price reach
// +10% before -5% (a likely winner we skipped) or -5% first (a good skip)? Settles after 6 h at the latest.
function trackRejects(price, why) {
  const R = S.rejects ||= [], cat = why ? why.split(/[(:0-9$]/)[0].trim().slice(0, 50) : null;
  for (const r of R) { if (r.done) continue; r.max = Math.max(r.max, price); r.min = Math.min(r.min, price);
    if (!r.first && price >= r.price * 1.10) r.first = 'up10'; else if (!r.first && price <= r.price * 0.95) r.first = 'down5';
    if (r.first || now() - r.at > 6 * 3.6e6) { r.done = true; r.endPct = Math.round((price / r.price - 1) * 1000) / 10; r.maxPct = Math.round((r.max / r.price - 1) * 1000) / 10; r.minPct = Math.round((r.min / r.price - 1) * 1000) / 10; r.result = r.first === 'up10' ? 'missed winner' : r.first === 'down5' ? 'good skip' : 'flat'; decide('reject_result', r); } }
  if (!cat) return;
  const last = R[R.length - 1];
  if (!last || last.cat !== cat || now() - last.at >= 30 * 60e3) { R.push({at: now(), cat, why: why.slice(0, 120), price, max: price, min: price, done: false}); }
  // Dec 4 (record-loss fix): the old cap (last 60 of all) dropped UNSETTLED rejects on busy bots (23 bots at the cap).
  // Unsettled ones are now always kept (bounded: they settle within 6 h); settled ones fill the rest of 60 (they are
  // already in the decision log and the hourly research archive).
  { const keep = R.filter(r => !r.done).slice(-120), sett = R.filter(r => r.done && now() - r.at < 48 * 3.6e6); S.rejects = [...sett.slice(-Math.max(0, 60 - keep.length)), ...keep].sort((a, b) => a.at - b.at); }
}
// After a rug-warning sell (owner, Dec 3: "re-evaluate the position and adjust the limits", no long wait):
// before buying the same coin again, liquidity has to have stopped draining, and the price has to be either clearly
// cheaper than where it sold (a lower buy level) or clearly back above it with buyers in control. The buy after a rug
// sell is half size with a tighter stop. Two rug sells within 2 hours make all of that stricter.
function rugRecheck(price, info) {
  S.afterRug = false;
  const R = S.rugExit; if (!R) return null;
  if (now() - R.at > 6 * 3.6e6) { S.rugExit = null; return null; }
  const strict = (R.count || 1) >= 2, liq = info?.liq;
  const l10 = rugAt(10).map(r => r[1]).filter(Number.isFinite);
  if (!Number.isFinite(liq)) return 'Re-checking after the rug sell: no liquidity reading yet';
  if (l10.length >= 2 && Math.min(...l10) < Math.max(...l10) * 0.9) return 'Re-checking after the rug sell: liquidity still moving around (last 10 min)';
  if (Number.isFinite(R.liq) && liq < R.liq * 0.95) return 'Re-checking after the rug sell: liquidity ' + k(liq) + ' is still under ' + k(R.liq) + ' where it sold';
  const C = confidence(price, info), need = strict ? 65 : 50;
  if (C.score < need) return 'Re-checking after the rug sell: confidence ' + C.score + '/100, needs ' + need;
  const dip = strict ? 0.90 : 0.95, back = strict ? 1.08 : 1.05;
  const cheaper = price <= R.price * dip;
  const reclaimed = price >= R.price * back && info?.buy5m > info?.sell5m && uptrend1h(price) === true && (!Number.isFinite(R.liqBefore) || liq >= R.liqBefore * 0.9);
  if (!cheaper && !reclaimed) return 'Re-checking after the rug sell (' + mcOrPx(R.price) + '): buys only ' + Math.round((1 - dip) * 100) + '% cheaper (' + mcOrPx(R.price * dip) + ') or once it is back ' + Math.round((back - 1) * 100) + '% above with buyers in control and liquidity back';
  S.afterRug = true;
  return null;
}
const mcOrPx = v => { const m = mcapOf(v, info); return m ? k(m) + ' MC' : '$' + v.toPrecision(4); };
// Owner (Dec 3, 5:36 PM CT, "Yes enact all of them"): three entry-quality rules from the real-candle simulation
// (bot/sim/entry-sim.mjs, report MEMEBOT_SECTION45_CONSOLIDATED_REPORT_DEC3.md section 13). Together (rule N6) they
// took the simulated loss from -$82 to about break-even, on few trades (41), so this is a trial, not proof.
//  1. Swing fits the stop: skip a coin whose normal hourly swing x1.5 is over 10% (the stop cap): ordinary wiggles
//     would stop it out.
//  2. Enough movement: skip a coin whose normal hourly swing is under 3%: it can't beat ~3% round-trip costs.
//  3. No chasing: skip when this hour's rise is over 0.6x the coin's normal hourly swing, or the price is 4%+ above its
//     3-hour average (the sim used 4 h; the bot keeps 3 h of prices).
// The normal hourly swing is the median of the last 20 hourly candles; without candles, the bot's own last 3 hours.
// Job 1d (owner, Dec 4 ~12:07 PM CT, ceiling "Don't go past 18%"): for NEW buys the initial stop is the coin's normal
// hourly swing + 3 points, never past -18%. A coin whose swing leaves under 2.5 points of cushion inside -18% (swing over
// 15.5%) is still blocked by the swing-fit check. Replaces the flat -10% maximum initial stop for new buys only.
const stopCap = p => p?.swStop?.pct ?? 10; // open trades from before swstop-v1 keep -10%
function hourSwing() {
  const c = barRange('intraday'); if (c) return {pct: c, src: 'hourly candles'};
  const h = S.hist.filter(([t]) => t >= now() - 3 * 3.6e6); if (!h.length || now() - h[0][0] < 55 * 60e3) return null;
  const r = [];
  for (let end = now(); end - 60 * 60e3 >= h[0][0] - 60e3; end -= 60 * 60e3) {
    const xs = h.filter(([t]) => t > end - 60 * 60e3 && t <= end).map(x => x[1]); if (xs.length >= 10) r.push((Math.max(...xs) / Math.min(...xs) - 1) * 100);
  }
  if (!r.length) return null; r.sort((a, b) => a - b); return {pct: r[r.length >> 1], src: 'own prices, ' + r.length + ' h'};
}
// chase-conf-v1: penalty = 5 at the old limit, +10 per extra normal hourly swing of rise (or +1 per point over 4% above the
// 4-hour average), max 15. The bigger of the two counts. 0 while the price is 10%+ under the 6-hour high (a rebound).
function chasePen(price, info) {
  const sw = hourSwing(); if (!sw || !(sw.pct > 0)) return {pen: 0};
  const s = sw.pct, hi6 = Math.max(0, ...(S.hi || []).filter(([t]) => t >= now() - 6 * 3.6e6).map(x => x[1]));
  if (hi6 > 0 && price <= hi6 * 0.9) return {pen: 0, rebound: true};
  let pen = 0, why = '';
  if (info?.ch1h != null) {
    const mk = S.market && !S.market.unknown && Number.isFinite(S.market.med1h) && S.market.med1h > 0 ? S.market.med1h : 0, own = info.ch1h - mk;
    if (own > 0.6 * s) { pen = Math.min(15, 5 + Math.round(10 * (own - 0.6 * s) / s)); why = 'ran up ' + info.ch1h.toFixed(1) + '% this hour (normal swing ' + s.toFixed(1) + '%)'; }
  }
  const xs = S.hist.filter(([t]) => t >= now() - 4 * 3.6e6).map(x => x[1]);
  if (xs.length >= 30) { const ext = (price / (xs.reduce((a, b) => a + b, 0) / xs.length) - 1) * 100; if (ext >= 4) { const p2 = Math.min(15, 5 + Math.round(ext - 4)); if (p2 > pen) { pen = p2; why = ext.toFixed(1) + '% above its 4-hour average'; } } }
  return {pen, why};
}
function entryQuality(price, info) {
  const sw = hourSwing();
  if (!sw) return 'Entry check: normal hourly swing not measured yet (needs hourly candles or 1 h of prices)';
  const s = sw.pct;
  S.entryQ = {swing: Math.round(s * 100) / 100, src: sw.src, at: now()};
  if (swingTooBig(s, swCeilFor(cfg.contract))) return 'Entry check: swings too much for the stop (normal hourly swing ' + s.toFixed(1) + '%; the stop is swing + 3 points but never past -' + swCeilFor(cfg.contract) + '%)';
  if (s < 3) return 'Entry check: moves too little to beat trading costs (normal hourly swing ' + s.toFixed(1) + '%, needs 3%+)';
  // chase-mkt-v1 (owner Dec 5 7:54 AM CT "Enact it now"): the part of this hour's rise that the whole market also made
  // doesn't count as chasing. Coin's 1h move minus the typical top-coin 1h move (only when the market is UP; a down or
  // unknown market never makes the check looser). USELESS was blocked at +7.3% vs 0.6x of a 4.3% swing.
  if (info?.ch1h != null) {
    const mk = S.market && !S.market.unknown && Number.isFinite(S.market.med1h) && S.market.med1h > 0 ? S.market.med1h : 0, own = info.ch1h - mk;
    if (!CHASE_CONF && own > 0.6 * s) return 'Entry check: no chasing (up ' + info.ch1h.toFixed(1) + '% this hour' + (mk ? ', ' + own.toFixed(1) + '% more than the market\'s ' + mk.toFixed(1) + '%' : '') + ', over 0.6x its normal ' + s.toFixed(1) + '% swing)';
  }
  // Dec 3 6:25 PM CT: 4-hour average, the value the entry simulation tested (3 h was only the bot's memory length).
  // Same data: 4 h blocks 9 of 268 moments that 3 h let through, never the reverse; -$0.48 vs -$1.87 over ~41 trades.
  const xs = S.hist.filter(([t]) => t >= now() - 4 * 3.6e6).map(x => x[1]);
  if (xs.length >= 30) { const avg = xs.reduce((a, b) => a + b, 0) / xs.length, ext = (price / avg - 1) * 100; if (!CHASE_CONF && ext >= 4) return 'Entry check: no chasing (' + ext.toFixed(1) + '% above its 4-hour average)'; }
  // Owner (Dec 4, 7:08 AM CT, "fix this now"; rules 2026-12-04a): no buy 25%+ above the 6-hour low. Evidence: funded
  // entries that far up lost -$0.71/trade (n 22) and -$1.05 per $10 on 1,712 skipped/shadow entries (MEMEBOT_REVIEW_FOLLOWUP_DEC4.md).
  const L6 = low6h(price), up6 = L6.pct;
  // Rules 2026-12-04c (owner-approved Dec 4 ~08:06 CT, Job 1b): no candle coverage AND under 3.9 h of own prices = no 6-hour
  // low = no funded buy (stricter only). Before 04c an unknown low did not block.
  if (L6.cover == null) return 'Entry check: no 6-hour low yet (' + L6.n + ' hourly candles, ' + L6.ownSpanH + ' h of own prices; needs 4 candles or 3.9 h)';
  if (up6 != null && up6 >= 25) return 'Entry check: late buy (' + up6.toFixed(0) + '% above the 6-hour low, limit 25%)';
  return null;
}
// % above the lowest price of the last 6 hours (hourly candle lows incl. the forming hour, plus the bot's own prices).
// null when fewer than 4 hourly candles are loaded (then the rule does not block; it is recorded as unknown).
function low6h(price) { return low6hInfo(S.bars?.h1 || [], S.hist || [], price, now(), S.bars?.at ?? null); } // pure version in bot/xs.mjs
function aboveLow6h(price) { return low6h(price).pct; }
// MB-50 (ChatGPT 10:33 PM): a buy that memory pressure blocks is DEFERRED, never queued. The full rules run first; only a
// buy that would otherwise go ahead is counted as deferred. Nothing is reserved or remembered: the next tick re-runs every
// check from scratch with fresh prices and a fresh quote. Sells, stops and the fast stop watch never come here.
// c5close-v1 (owner Dec 9 4:43 AM CT "Go with 1 and 2 now"): no mid-candle buys. A new buy happens only in the first 90 s of a
// 5-min candle, and only if every buy check was still passing at the end of the candle that just closed (the last check in
// it) and still passes now. Adds to open trades are not affected. Env C5_ENTRY=off reverts.
const C5_ENTRY = process.env.C5_ENTRY !== 'off';
function candleGate(pass) {
  if (!C5_ENTRY) return null;
  const bar = Math.floor(now() / 300e3), c = S.c5 ||= {};
  if (c.bar !== bar) { c.closePass = !!c.lastPass && c.bar === bar - 1; c.closeBar = c.bar; c.bar = bar; }
  c.lastPass = pass;
  if (!pass) return null;
  if (c.closePass && c.closeBar === bar - 1 && now() - bar * 300e3 < 90e3) return null;
  return 'Buy signal on: waiting for the 5-min candle to close with it still on (buys only after a closed candle)';
}
// hyb-v1 (owner Dec 9 7:14 PM CT "OK, turn it on now", after the entry replays): every buy signal except bounce buys and the
// owner's one-time buy rests as a bot-side limit at the PLANNED ENTRY = halfway between the signal price and the lowest price
// of the last hour, for up to 60 min. Price reaches it -> buy there (safety checks re-run: rug flags, loss limits, loss
// pause, mint/freeze). No dip in 60 min -> buy at the market only if the buy rules still pass and the price is above the
// signal price (a runner); otherwise skip. Replay on 54 real trades: market -$15.07, this -$3.60 (47 bought). Env HYB=off reverts.
const HYB = process.env.HYB !== 'off', HYB_MS = Number(process.env.HYB_MIN ?? 60) * 60e3, HYB_V = 'hyb-v1';
function hybSafety(price, info) {
  if (!info || info.mintOff !== true || info.freezeOff !== true) return 'mint or freeze authority';
  if (cfg.rugGuard) { const red = rugFlags(info, 0) || chartFlags(price); if (red) return 'rug check: ' + red.join('; '); }
  if (S.totalPnl <= -cfg.totalLossLimit || S.day.pnl <= -cfg.dailyLossLimit) return 'loss limit';
  if (LOSS_PAUSE_H > 0 && S.lossLock?.at && now() - S.lossLock.at < LOSS_PAUSE_H * 3.6e6) return 'loss pause';
  return null;
}
function hybGate(price, info, why) {
  S.hybFill = null;
  if (!HYB || S.pos) { S.hyb = null; return why; }
  if (S.ownerBuy || DBO_CFG) { S.hyb = null; return why; } // dbo-live-v1: breakout bots never use the planned-entry wait // ownerbuy-v1: the owner's own price, no planned-entry wait
  let H = S.hyb; if (H && now() - H.at > HYB_MS + 10 * 60e3) H = S.hyb = null; // stale (e.g. after a long restart gap)
  const pk = v => mcOrPx(v);
  if (H) {
    if (price <= H.L) { const ms = H.flags?.momBuy?.stop, bad = hybSafety(price, info) || (ms && price <= ms * 1.02 ? 'too close to the momentum stop' : null);
      if (!bad) { Object.assign(S, H.flags || {}); S.buyAt = price * 1.01; S.hybFill = {v: HYB_V, how: 'limit', sig: H.sig, L: H.L, px: price, waitMin: Math.round((now() - H.at) / 60e3)}; S.hyb = null; decide('hyb_fill', S.hybFill); return null; }
      return 'Planned entry ' + pk(H.L) + ' reached, but not safe to buy (' + bad + ')'; }
    if (now() - H.at >= HYB_MS) {
      if (!why && price > H.sig) { S.hybFill = {v: HYB_V, how: 'market after 60 min (price above the signal)', sig: H.sig, L: H.L, px: price, waitMin: Math.round((now() - H.at) / 60e3)}; S.hyb = null; decide('hyb_fill', S.hybFill); return null; }
      decide('hyb_skip', {sig: H.sig, L: H.L, px: price, rulesOk: !why}); log('Planned entry ' + pk(H.L) + ' not reached in ' + Math.round(HYB_MS / 60e3) + ' min and the price (' + pk(price) + ') is not above the signal price (' + pk(H.sig) + ')' + (why ? ' or the buy rules no longer pass' : '') + ': buy skipped.');
      S.hyb = null; S.hybSkipAt = now(); return why || 'Planned entry not reached in 60 min and the price is not above the signal: skipped';
    }
    return 'Waiting for the planned entry ' + pk(H.L) + ' (signal at ' + pk(H.sig) + ', ' + Math.round((now() - H.at) / 60e3) + ' of ' + Math.round(HYB_MS / 60e3) + ' min; buys at the market after that if still higher)';
  }
  if (why || S.bounceBuy || S.buyNow || S.ownerBuy) return why;
  if (S.hybSkipAt && now() - S.hybSkipAt < 5 * 60e3) return 'Planned entry just skipped: waiting for a fresh signal';
  const h = S.hist.filter(([t]) => t >= now() - 3.6e6).map(x => x[1]), lo = h.length ? Math.min(...h, price) : price, L = Math.min(price, (price + lo) / 2);
  if (L >= price * 0.997) { S.hybFill = {v: HYB_V, how: 'already at the planned entry', sig: price, L, px: price, waitMin: 0}; decide('hyb_fill', S.hybFill); return null; }
  S.hyb = {v: HYB_V, at: now(), sig: price, L, lo1h: lo, flags: {momBuy: S.momBuy, dipBuy: S.dipBuy, updhBuy: S.updhBuy, downMarket: S.downMarket}};
  decide('hyb_set', {sig: price, L, lo1h: lo}); log('Buy signal: limit set at the planned entry ' + pk(L) + ' (halfway to the 1-hour low ' + pk(lo) + ', ' + ((1 - L / price) * 100).toFixed(1) + '% under). Waits up to ' + Math.round(HYB_MS / 60e3) + ' min, then buys at the market only if the price is above ' + pk(price) + '.');
  return 'Waiting for the planned entry ' + pk(L) + ' (signal at ' + pk(price) + ', 0 of ' + Math.round(HYB_MS / 60e3) + ' min)';
}
function canBuy(price, info) { return hybGate(price, info, canBuy0(price, info)); }
function canBuy0(price, info) {
  const rules = canBuyRules(price, info), memHigh = MEMLV >= 3 && Date.now() - MEMAT < 30e3;
  const why = rules || (S.dipBuy || S.buyNow || S.ownerBuy || S.dboBuy || memHigh ? null : candleGate(true)); // owner one-time "buy now" and dip signals skip the candle wait
  if (rules) candleGate(false);
  if (why || !memHigh) return why;
  const d = S.memDeferrals || (S.memDeferrals = {n: 0, log: []});
  if (Date.now() - (d.lastAt || 0) > 60e3) { d.n++; d.log.push({at: Date.now(), price, conf: S.confidence ?? null}); d.log = d.log.slice(-20); log('Buy deferred: server memory is high. Nothing is queued; it will be re-checked from scratch with fresh prices when memory recovers. Stops and sells keep running.'); }
  d.lastAt = Date.now();
  return 'Server memory is high: this buy is deferred (not queued); it is re-checked from scratch when memory recovers. Stops and sells keep running';
}
// PP2 shadow (ChatGPT 11:41 PM post-pump review, trimmed by the coordinator; RESEARCH ONLY, frozen as pp2-v1). When the
// post-pump rule blocks a buy, re-run the remaining buy rules once WITHOUT it (bot state saved and restored around the
// call, so nothing changes), and record (a) whether post-pump was the ONLY failing rule, and (b) whether PP2 (post-pump
// as a 10-point confidence penalty instead of a block) would have bought. Outcomes settle like the skipped-buy tracker.
// Never buys, never changes a trade.
let PP_SKIP = false;
const PP2 = {v: 'pp2-v1', penalty: 10, need: 70};
function ppShadow(price, info, off) {
  const L = S.pp2Log ||= [], last = L[L.length - 1];
  if (last && now() - last.at < 30 * 60e3) return; // one per 30 min per coin (same episode)
  const keep = ['rugBlockedAt', 'downMarket', 'buyAt', 'buyNow', 'bounceBuy', 'bounceWhy', 'needRecover', 'lastStopPrice', 'reviews', 'tune'], snap = {};
  for (const k2 of keep) snap[k2] = S[k2] === undefined ? undefined : JSON.parse(JSON.stringify(S[k2]));
  let other = null, C = null;
  try { PP_SKIP = true; QUIET.on = true; other = canBuyRules(price, info); C = confidence(price, info); } catch (e) { other = 'shadow error: ' + e.message; }
  finally { PP_SKIP = false; QUIET.on = false; for (const k2 of keep) { if (snap[k2] === undefined) delete S[k2]; else S[k2] = snap[k2]; } }
  const conf = C?.score ?? null, pp2Buy = other == null && conf != null && conf - PP2.penalty >= PP2.need;
  L.push({at: now(), v: PP2.v, price, off: +off.toFixed(1), ch24h: info.ch24h ?? null, ch1h: info.ch1h ?? null, conf, adjConf: conf == null ? null : conf - PP2.penalty, onlyRule: other == null, other: other ? String(other).split(/[(:0-9$]/)[0].trim().slice(0, 50) : null, pp2Buy, max: price, min: price, done: false});
  S.pp2Log = L.filter(r => !r.done || now() - r.at < 72 * 3.6e6).slice(-40);
}
function ppSettle(price) { for (const r of S.pp2Log || []) { if (r.done) continue; r.max = Math.max(r.max, price); r.min = Math.min(r.min, price);
  if (!r.first && price >= r.price * 1.10) r.first = 'up10'; else if (!r.first && price <= r.price * 0.95) r.first = 'down5';
  if (r.first || now() - r.at > 6 * 3.6e6) { r.done = true; r.endPct = Math.round((price / r.price - 1) * 1000) / 10; r.maxPct = Math.round((r.max / r.price - 1) * 1000) / 10; r.minPct = Math.round((r.min / r.price - 1) * 1000) / 10; decide('pp2_result', r); } } } // Dec 4: copied to the decision log (S.pp2Log keeps 72 h)
// ---------- Momentum mode (mom-v2, owner Dec 4 1:10 PM CT: trailing stop, no cap). Exact rule: momBreakout() + momStopNow() in bot/xs.mjs. ----------
// MOM_FUNDED: real-money momentum buys. Off until the owner OKs the exact rule; the paper record below runs either way.
const MOM_FUNDED = true; // owner Dec 4 1:15 PM CT: "no lets launch it now" (reply to the momentum v2 live-approval post)
function momCheck(price, info) {
  const h = S.hist.filter(([t]) => t >= now() - 60 * 60e3 && t <= now() - 30e3); if (h.length < 10 || now() - h[0][0] < 45 * 60e3) return {ok: false, why: 'collecting 45+ min of prices'};
  const l15 = S.hist.filter(([t]) => t >= now() - 15 * 60e3).map(x => x[1]);
  return momBreakout({price, hiPrev1h: Math.max(...h.map(x => x[1])), low15: Math.min(...l15, price), up6: low6h(price).pct, ch1h: info?.ch1h, ch24h: info?.ch24h, buy5m: info?.buy5m, sell5m: info?.sell5m, buy1h: info?.buy1h, sell1h: info?.sell1h});
}
// Paper record of every momentum signal (one per 30 min per coin), settled by the same trailing stop as the real trade (or after 48 h).
function momShadow(price, M) {
  const L = S.momLog ||= [], last = L[L.length - 1]; if (last && now() - last.at < 30 * 60e3) return;
  const r = {at: now(), v: MOM_VERSION, price, stop: M.stop, why: M.why, funded: MOM_FUNDED && !!live, max: price, min: price, conf: S.confidence ?? null};
  L.push(r); S.momLog = L.filter(x => !x.done || now() - x.at < 72 * 3.6e6).slice(-40); decide('mom_signal', r);
}
function momSettle(price) {
  for (const r of S.momLog || []) { if (r.done) continue;
    const st = momStopNow({entry: r.price, stop: r.stop, peak: r.max}); r.max = Math.max(r.max, price); r.min = Math.min(r.min, price);
    // Owner (Dec 4 1:11 PM CT) asked to "let it run until the confidence number says to sell": record where that exit would have been (confidence under 40), to compare with the trail.
    if (!r.confSell && S.confidence != null && S.confidence < 40 && now() - r.at > 60e3) r.confSell = {at: now(), conf: S.confidence, pct: Math.round((price / r.price - 1) * 1000) / 10};
    const how = price <= st ? (st > r.stop ? 'trail' : 'stop') : now() - r.at > 48 * 3.6e6 ? '48h' : null;
    if (how) { r.done = true; r.how = how; r.endPct = Math.round(((how === '48h' ? price : st) / r.price - 1) * 1000) / 10; r.netPct = Math.round((r.endPct - 2.7) * 10) / 10; decide('mom_result', r); } }
}
// coinmem-v1 (owner Dec 9 1:37 PM CT): every bot on this coin shares one loss memory (bot/coinmem.mjs). publish = add this
// bot's own losses/wins to the coin's file; then adopt what other bots learned: a newer loss pause/lock, the latest loss
// time, their loss reviews and wins (read by lessons-v2), and their tuned minimums while the coin's last loss is < 24 h old.
const CM_ON = process.env.COIN_MEM !== 'off' && !!process.env.STATE_ROOT, CM_ROOT = process.env.STATE_ROOT, CM_SRC = String(STATE_FILE).split('/').slice(-2).join('/');
let cmAt = 0;
function cmSync(publish) {
  if (!CM_ON) return; cmAt = now();
  try {
    const M = publish ? cmSave(CM_ROOT, MINT, cmExtract(S, CM_SRC)) : cmMerge(cmLoad(CM_ROOT, MINT), null);
    if (!M) return;
    if (M.lossLock && M.lossLock.src !== CM_SRC && (!S.lossLock || M.lossLock.at > S.lossLock.at)) { S.lossLock = {...M.lossLock, shared: true}; log('Shared coin memory: another bot on ' + cfg.coinName + ' lost at ' + new Date(M.lossLock.at - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ') + ' CT, its loss pause and lessons apply here too.'); }
    if ((M.lastLossAt || 0) > (S.lastLossAt || 0)) S.lastLossAt = M.lastLossAt;
    const mineR = new Set((S.reviews || []).map(r => r.at)), mineW = new Set((S.closed || []).map(c => c.at));
    S.cmReviews = (M.reviews || []).filter(r => !mineR.has(r.at)); S.cmWins = (M.wins || []).filter(w => !mineW.has(w.at));
    if (M.tune && now() - (M.lastLossAt || 0) < 24 * 3.6e6) { const T = S.tune || (S.tune = {notes: []});
      if ((M.tune.minConf || 0) > (T.minConf || 0)) T.minConf = M.tune.minConf; if (M.tune.needBuyers) T.needBuyers = true; if ((M.tune.minSwing || 0) > (T.minSwing || 0)) T.minSwing = M.tune.minSwing; }
  } catch (e) { log('Shared coin memory read failed: ' + String(e.message).slice(0, 80)); }
}
const OWNERBUY_V = 'ownerbuy-v1', mcM = v => v >= 1e6 ? '$' + (v / 1e6).toFixed(1) + 'M' : '$' + Math.round(v / 1000) + 'K';
function ownerBuyOrder() {
  try { const L = JSON.parse(fs.readFileSync(new URL('./buyat.json', import.meta.url), 'utf8'));
    for (const o of Array.isArray(L) ? L : []) if (o && o.mint === cfg.contract && o.id && o.maxMc > 0 && !(S.ownerBuyDone || []).includes(o.id) && !(o.expires && now() > Date.parse(o.expires))) return o;
  } catch (e) {} return null;
}
function canBuyRules(price, info) {
  if (CM_ON && !S.pos && now() - cmAt > 60e3) cmSync(!cmAt);
  if (S.pos) return 'Already holding';
  if (BANNED.has(cfg.contract)) return BAN_LIST.find(b => b.mint === cfg.contract)?.until ? 'Off the hunt for today (owner)' : 'Banned by the owner: never buy this coin again';
  // Re-entry after a WINNING position (Dec 3; FLOAT re-bought 7 s after a +$0.08 sale on the same bounce signal).
  // No waiting time (owner: no cooldowns). Evidence instead: buy again only when the price is back ABOVE the sale price.
  // Rules k first also allowed a re-buy after a fall of 2x the hourly swing; the exact comparison (9:20 PM, B1 vs B2 on
  // 3 entry sets) showed that exception made results worse in the two larger sets (-56.0 -> -67.0, -87.2 -> -93.8), so
  // it was removed (rules l). "Winning" = the WHOLE position's result incl. earlier partial sales. Stored per coin
  // address, kept across restarts (S is saved to this bot's state file).
  // After a LOSING position the owner's existing rule (price back above the sell) still applies on its own.
  if (S.lastWinExit && (!S.lastWinExit.mint || S.lastWinExit.mint === MINT)) { const w = S.lastWinExit;
    if (price > w.price) { decide('reentry_ok', {why: 'price back above the winning sale', price, exit: w.price}); S.lastWinExit = null; }
    else return 'Re-entry after a winning trade: waiting for the price to go back above the sale (' + mcOrPx(w.price) + ')';
  }
  { const pz = live && buyPause(); if (pz) return 'Buying is PAUSED (' + pz + '). Open trades keep their stops.'; }
  if (!info) return 'Couldn\'t confirm the contract on Jupiter';
  if (info.mintOff !== true || info.freezeOff !== true) return 'Mint or freeze authority is on (unsafe)';
  if ((info.liq ?? 0) < cfg.minLiquidity) return 'Liquidity under ' + usd(cfg.minLiquidity, 0);
  // minmc-v1 (Dec 4 ~6 PM CT, owner idea "stop buying coins less than 1 million"): new buys need market cap $1M+.
  // MINMC_ALL=false spares the owner's own bots (STEADY, LEAN, WARREN...); only screener/bounce coins are gated. Open trades untouched.
  const subMc = DIP_ON && info.mcap >= DIP_MIN_MC && info.mcap < MINMC_USD; // dip-v1: coins under the minimum may buy, but ONLY by the dip rule
  const dipZone = DIP_ON && info.mcap >= DIP_MIN_MC && info.mcap < DIP_MAX_MC; // $250K-$1M: the dip rule can also buy here
  if (!subMc && minMcBlocks({on: MINMC_ON, all: MINMC_ALL, screener: SCREENER_BOT, mcap: info.mcap, min: MINMC_USD})) { decide('minmc_block', {mcap: info.mcap}); return 'Market cap ' + k(info.mcap) + ' is under the $1M minimum for new buys'; }
  // ownerbuy-v1 (owner Dec 11 12:19 AM CT "play the one I was just in wait for it to get back to my buying point"): a one-time
  // owner buy of an exact contract (bot/buyat.json) when its MC is at or under the owner's price. Skips the confidence bar and
  // the trend/lesson gates; the safety checks above, the pause switch, the rug checks and the daily loss limit still apply.
  S.ownerBuy = null;
  { const O = ownerBuyOrder(); if (O) {
    if (!(info.mcap > 0)) return 'Owner limit buy ' + O.id + ': no market cap reading yet';
    if (info.mcap > O.maxMc) { if (S.lastOB !== O.id) { S.lastOB = O.id; decide('ownerbuy_wait', {id: O.id, maxMc: O.maxMc, mcap: info.mcap}); } return 'Owner limit buy: waiting for MC ' + mcM(O.maxMc) + ' or lower (now ' + mcM(info.mcap) + ')'; }
    if (cfg.rugGuard !== false) { const red = rugFlags(info, 0) || chartFlags(price); if (red) { S.rugBlockedAt = now(); return 'Owner limit buy reached, but the rug check failed: ' + red.join('; '); } }
    if (S.day.pnl <= -cfg.dailyLossLimit) return 'Daily loss limit hit. No more buys today';
    S.ownerBuy = {...O, mcAtSignal: info.mcap, pxAtSignal: price}; S.bounceBuy = null; S.momBuy = null; S.dipBuy = null; S.updhBuy = null; S.buyAt = price * 1.01;
    decide('ownerbuy_signal', {id: O.id, mcap: info.mcap, price}); return null; } }
  // owneronly-v1 (owner Dec 11 9:40 PM CT MEW plan): a bot made only for an owner order (cfg.ownerOnly) never buys on its own rules.
  if (cfg.ownerOnly) return 'Owner-only bot: waits for the owner\'s order in buyat.json';
  // dbo-live-v1 (owner Dec 11 5:47 PM CT "Activate that now" + "Yes" to real money for the daily breakout strategy): this bot
  // runs for ONE daily-breakout signal (cfg.dbo, from the Actions scan feed dbo-signals-solana.json via the server). Buys once
  // while the signal is valid (12 h after the daily close), price at or under close x1.10 and above the stop, $500K+ MC.
  // Safety checks above + rug check + daily loss limit apply; the confidence bar, late-buy, calm/chase, planned-entry, candle
  // wait and evgate do not. Exits: hard stop at stopPx, break-even +1.5% once +15%, sell all at +30% (dboExit). Env DBO=off.
  S.dboBuy = null;
  if (DBO_CFG) { const D = DBO_CFG, key = cfg.contract + ':' + D.closeAt;
    if ((S.dboDone || []).includes(key)) return 'Breakout signal already used (one buy per daily breakout)';
    if (!DBO_ON) return 'Breakout buys are off (DBO=off)';
    if (now() >= D.validUntil) return 'Breakout signal expired (' + new Date(D.validUntil - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ') + ' CT)';
    if (!(info.mcap >= DBO_MIN_MC)) return 'Breakout: market cap ' + (info.mcap > 0 ? mcM(info.mcap) : 'unknown') + ' is under $500K';
    if (!(price <= D.maxEntry)) return 'Breakout: price is over the max entry ' + mcOrPx(D.maxEntry) + ' (close +10%)';
    if (!(price > D.stopPx * 1.02)) return 'Breakout: price is at or under the stop ' + mcOrPx(D.stopPx);
    if (cfg.rugGuard !== false) { const red = rugFlags(info, 0) || chartFlags(price); if (red) { S.rugBlockedAt = now(); return 'Breakout signal, but the rug check failed: ' + red.join('; '); } }
    if (S.day.pnl <= -cfg.dailyLossLimit) return 'Daily loss limit hit. No more buys today';
    S.dboBuy = {v: DBO_V, key, closeAt: D.closeAt, close: D.close, maxEntry: D.maxEntry, stopPx: D.stopPx, beAt: D.beAt, be: D.be, tpAll: D.tpAll, mcAtSignal: info.mcap, price};
    S.bounceBuy = null; S.momBuy = null; S.dipBuy = null; S.updhBuy = null; S.buyAt = price * 1.01;
    decide('dbo_signal', S.dboBuy); return null; }
  // Owner (Dec 3, 4:12 AM CT): every bot needs the daily AND hourly trend up (daily may be flat), read from Jupiter's
  // own 24h/1h change so the daily reading is never missing. Real money also needs a coin with at least 1 full day of
  // trading history; younger coins are practice only.
  // noage-v1 (owner Dec 10 9:53 PM CT "it doesn't need to be a day old just remove that limit we have other safeguard in place"): no coin-age gate unless a coin config sets minCoinAgeH.
  if (live && cfg.minCoinAgeH != null && cfg.minCoinAgeH !== 0) {
    if (!info.created) return 'Coin age unknown: real-money buys need at least 1 day of history';
    const ageH = (now() - info.created) / 3.6e6;
    if (ageH < (cfg.minCoinAgeH ?? 24)) return 'Coin is only ' + (ageH < 1 ? Math.round(ageH * 60) + ' min' : ageH.toFixed(1) + 'h') + ' old: real money waits for 1 full day of history';
  }
  if (info.ch24h == null) return 'No 24h reading yet from Jupiter';
  // Momentum mode: a runner pulling back and turning up skips the dip-buy gates (confidence, down day/hour/market,
  // post-pump, late buy, chasing, swing fit) but NOT the safety checks above or the rug, loss-limit and buy-limit checks below.
  S.momBuy = null; let M = null; try { M = momCheck(price, info); } catch (e) { M = {ok: false, why: 'error: ' + String(e.message).slice(0, 60)}; }
  S.momSig = {at: now(), ok: !!M.ok, why: M.why}; if (M.ok) momShadow(price, M);
  const momOk = !!(M.ok && MOM_FUNDED && !subMc);
  S.updhBuy = null; S.dipBuy = null; const D = dipZone ? dipCheck(price, info) : {ok: false}, dipOk = !!D.ok && !momOk; S.dipSig = dipZone ? {at: now(), ok: dipOk, why: D.why} : null;
  // Owner (Dec 3, 1:55 PM CT): "down today" is one weighted factor, not a hard block. A coin down on the day loses the
  // 10 "up on the day" points plus a penalty that grows with the drop (1 point per 3%, max 15, inside confidence()),
  // and then needs confidence 70+ to buy. A recovering coin with strong flow, trend and support can still qualify.
  { const g = lessons2Gate(info); if (g) { const k = g.split('(')[0]; if (S.lastL2 !== k) { S.lastL2 = k; decide('lessons2_block', {v: LESSONS2_V, why: g}); } return g; } S.lastL2 = null; }
  if (!momOk && !dipOk && info.ch24h < -1) { const C = confidence(price, info); if (C.score < 70) return 'Down today (' + info.ch24h.toFixed(1) + '%): confidence ' + C.score + '/100 after the down-day penalty, needs 70+'; }
  // Owner (Dec 3, 5:36 PM CT, "Yes enact all of them"): "up this hour" is a WEIGHTED factor, no longer a hard block.
  // The simulation and the skipped-buy tracker showed the hard block stopped more winners (12) than losers (7). A coin
  // not up on the hour misses the 15 "1h trend up" points inside confidence and needs confidence 70+ to buy.
  if (!momOk && !dipOk && (info.ch1h == null || !(info.ch1h > 0)) && !pullbackSetup(price, info)) { const C = confidence(price, info); if (C.score < 70) return 'Hourly trend not up (' + (info.ch1h == null ? '?' : info.ch1h.toFixed(1) + '%') + ' this hour): confidence ' + C.score + '/100, needs 70+ when not up on the hour'; }
  // lossfix-v1 (owner Dec 5 "it shouldn't buy again until the analysis makes changes"): after a loss, NO re-buy of this
  // coin (momentum included) until a lesson from that loss has changed how it buys. Lessons at the sell count; if none
  // applies, after 4 h the default lesson raises this coin's confidence bar 5 above the losing buy (max 90).
  // momconf-v1 (built Dec 6 9 PM CT, NOT live until the owner's exact yes): momentum buys need confidence 75+. Both momentum
  // losers were low confidence (PQC 71, 4CHAN 61), all 5 winners 92-110 (QST 98). Env MOM_MIN_CONF (0 = off).
  if (momOk && MOM_MIN_CONF > 0) { const C = confidence(price, info); if (C.score < MOM_MIN_CONF) return 'Momentum buy needs confidence ' + MOM_MIN_CONF + '+ (now ' + C.score + ')'; }
  if (LOSSFIX && momOk && S.tune?.momMinConf) { const C = confidence(price, info); if (C.score < S.tune.momMinConf) return 'Lesson from a momentum loss on this coin: momentum buy needs confidence ' + S.tune.momMinConf + '+ (now ' + C.score + ')'; }
  // losspause-v1 (owner Dec 8 8:3x PM CT "If we take a loss on a coin pause that coin for 6 hours. Until new review is done"):
  // after ANY losing sale this coin can't buy for 6 h (momentum too), whatever the loss review decided. Env LOSS_PAUSE_H (0 = off).
  if (LOSS_PAUSE_H > 0 && S.lossLock?.at && now() - S.lossLock.at < LOSS_PAUSE_H * 3.6e6) return 'Lost on this coin: paused ' + LOSS_PAUSE_H + ' h after the loss (buys allowed again at ' + new Date(S.lossLock.at + LOSS_PAUSE_H * 3.6e6 - 6 * 3.6e6).toISOString().slice(11, 16) + ' CT)';
  if (LOSSFIX && S.lossLock && !S.lossLock.changed) return 'Lost on this coin: no re-buy until its loss review changes how it buys (default lesson at ' + new Date(S.lossLock.at + 4 * 3.6e6 - 6 * 3.6e6).toISOString().slice(11, 16) + ' CT)';
  if (!momOk && !dipOk) { const g = reviewGate(price); if (g) return g; }
  { // Review strategy fix 2 (Dec 3): post-pump guard. A coin can be "up today" while it is dumping from a spike, so also
    // check how far it sits under its 24h high. Far under the high (35%+), or 20%+ under after a 100%+ day, while the
    // last 15 min is still falling = a fading pump: no buy.
    const hi = high24();
    if (hi) {
      const off = (1 - price / hi) * 100, h15 = S.hist.filter(([t]) => t >= now() - 15 * 60e3), falling = h15.length >= 3 && price < h15[0][1];
      if (!momOk && !dipOk && falling && (off >= 35 || (off >= 20 && info.ch24h >= 100)) && !PP_SKIP) { ppShadow(price, info, off); return 'Fading after a pump: ' + off.toFixed(0) + '% under its 24h high and still falling (last 15 min)'; }
    }
  }
  if (!momOk && S.tune?.needBuyers && !(info?.buy5m > info?.sell5m)) return 'Lesson from a loss on this coin: needs more buyers than sellers (5 min) first';
  if (!momOk && S.tune?.minSwing) { const sw = hourSwing()?.pct; if (!(sw >= S.tune.minSwing)) return 'Lesson from a loss on this coin: needs an hourly swing of ' + S.tune.minSwing + '%+ (now ' + (sw == null ? 'unknown' : sw.toFixed(1) + '%') + ')'; }
  if (!momOk && S.tune?.minConf) { const C = confidence(price, info); if (C.score < S.tune.minConf) return 'Tuned for this coin: needs confidence ' + S.tune.minConf + '+ (now ' + C.score + '), from its loss reviews'; }
  if (cfg.rugGuard) {
    // Looks back over the last 20 minutes of the price chart (loaded from 5-min candles at startup, so no waiting),
    // plus the coin's current safety numbers. After a red flag it pauses 2 min, then buys if everything is clean again.
    const red = rugFlags(info, 0) || chartFlags(price);
    if (red) { S.rugBlockedAt = now(); return 'Rug check failed: ' + red.join('; ') + '. Checking again in 2 min'; }
    // owner's rule (Dec 2): only a short pause; if every signal is clean again after 2 min (false alarm), it can buy
    if (now() - (S.rugBlockedAt || 0) < (cfg.rugPauseMin ?? 2) * 60e3) return 'Rug check: short 2-min pause after a red flag';
    const rr = rugRecheck(price, info); if (rr) return rr;
  }
  if (S.totalPnl <= -cfg.totalLossLimit) return 'Total loss limit hit (' + usd(cfg.totalLossLimit, 0) + '). Bot stopped buying';
  if (S.day.pnl <= -cfg.dailyLossLimit) return 'Daily loss limit hit. No more buys today';
  if (dailyBuyLimitHit(S.day.lossBuys, !!S.pos, cfg.maxBuysPerDay)) return 'Max losing buys for today reached (' + (S.day.lossBuys || 0) + ' losing buys on this coin today; profitable buys don\'t count)';
  if (!S.lastExitRug && now() - (S.lastExitAt || 0) < cfg.waitAfterSellMin * 60e3) return 'Waiting ' + cfg.waitAfterSellMin + ' min after the last sell';
  // Dec 4 (PQC: momentum stop -$3.92, re-bought 5 min later, -$1.97): after a losing momentum sale, no momentum re-buy
  // of the same coin until tomorrow (mom-norebuy-v1). Only the momentum path; this coin's normal buy rules are unchanged.
  if (momOk && MOM_NO_REBUY && momLostToday(S.closed, dayKey, now())) { decide('mom_norebuy', {}); return 'Momentum: lost on this coin today, no momentum re-buy until tomorrow'; }
  if (momOk) { const md = momDayPnl(); if (md == null || md <= -MOM_DAY_LOSS_USD) { decide('mom_day_stop', {pnl: md}); return md == null ? 'Momentum buys paused: could not read today\'s momentum results' : 'Momentum daily loss stop: ' + usd(md) + ' today (limit -$' + MOM_DAY_LOSS_USD + '), no new momentum buys until tomorrow'; } }
  if (momOk) { S.momBuy = {...M, price}; S.momCost = null; S.bounceBuy = null; S.buyAt = price * 1.01; decide('mom_buy_signal', {price, why: M.why, stop: M.stop}); return null; }
  if (dipOk) { S.dipBuy = {...D, price}; S.bounceBuy = null; S.buyAt = price * 1.01; decide('dip_buy_signal', {v: DIP_VERSION, price, why: D.why, off: D.off, mcap: info.mcap}); return null; }
  if (subMc) return 'Under $1M MC: only the dip rule can buy this coin (' + (D.why || 'no dip signal') + ')';
  S.downMarket = false;
  if (marketDown()) {
    // Owner (Dec 3, 2:19 PM CT): "the red market should not stop buys if confidence is high". The old down-market block
    // (coin up against the market + more buyers than sellers + 75+) is replaced: the weak market is already taken out of
    // confidence (fewer market points plus a penalty), and the coin needs confidence 70+ after that, like a down day.
    const C = confidence(price, info), known = S.market && !S.market.unknown;
    if (C.score < 70) return (known ? `Market is down (${Math.round(S.market.up1h * 100)}% of ${S.market.n} top coins up). ` : 'No fresh market reading (counted as weak). ') + `Confidence ${C.score}/100 after the market penalty, needs 70+`;
    S.downMarket = true;
  }
  if (cfg.buyNowId && S.buyNowDone !== cfg.buyNowId) { S.buyAt = price * 1.01; S.buyNow = true; return null; } // owner asked for a one-time buy now
  { const q = entryQuality(price, info); if (q) return q; }
  // Owner (Dec 2): bounce buy on every coin. Buys when either the bounce rule or the coin's own rule says yes.
  S.bounceBuy = null;
  if (cfg.bounceRule !== false) {
    const b = bounceCheck(price);
    S.bounceWhy = b.why;
    if (b.ok) { S.buyAt = b.buyAt; S.bounceBuy = b; return null; }
  }
  const own = ruleCheck(price, info);
  if (own && updh(info)) { const C = confidence(price, info);
    if (C.score >= 70) { S.updhBuy = {v: UPDH_V, ch1h: info.ch1h, ch24h: info.ch24h, conf: C.score, mkt: S.market?.up1h ?? null}; S.buyAt = price * 1.01; decide('updh_buy_signal', S.updhBuy); return null; }
    return 'Up ' + info.ch1h.toFixed(1) + '% this hour and ' + info.ch24h.toFixed(1) + '% today (market skipped): confidence ' + C.score + '/100, needs 70+'; }
  if (own && updhBase(info)) { const v = vol1h(info); decide('updh_vol_block', {vol1h: v, bar: updhVolBar()}); return own + '. Up on the hour and the day, but only ' + (v == null ? 'unknown $' : usd(v)) + ' traded in the last hour (up-hour-and-day buys need $' + Math.round(updhVolBar() / 1000) + 'K+' + (THIN ? ', ' + THIN.name + ' own note' : '') + ')'; }
  return own && S.bounceWhy && cfg.bounceRule !== false ? own + '. Bounce rule: ' + S.bounceWhy : own;
}
function ruleCheck(price, info) {
  if (cfg.bounceOnly) return 'Bounce rule only';
  if (cfg.pullbackPct) { // small pullback in a runner: X% under the recent high, then a bounce off the low
    const win = (cfg.pullbackWindowMin ?? 60) * 60e3, h = S.hist.filter(([t]) => t >= now() - win);
    if (h.length < 3 || h[0][0] > now() - win * 0.5) return 'Collecting recent prices';
    let hiI = 0; h.forEach((x, i) => { if (x[1] >= h[hiI][1]) hiI = i; });
    const top = h[hiI][1], low = Math.min(...h.slice(hiI).map(x => x[1])), off = (1 - price / top) * 100;
    S.buyAt = top * (1 - cfg.pullbackPct / 100);
    if (cfg.rearmPct && S.needRecover && price < (S.lastStopPrice || 0) * (1 + cfg.rearmPct / 100)) return 'After a stop: waiting for a ' + cfg.rearmPct + '% bounce first';
    S.needRecover = false;
    if (off > (cfg.maxPullbackPct ?? 35)) return 'Dropped ' + Math.round(off) + '% from its recent high, too deep (could be dumping)';
    if (off < cfg.pullbackPct) return 'Waiting for a ' + cfg.pullbackPct + '-' + (cfg.maxPullbackPct ?? 35) + '% pullback from the recent high (now ' + Math.max(0, off).toFixed(1) + '%)';
    if (price < low * (1 + (cfg.bouncePct ?? 2) / 100)) return 'Pulled back ' + off.toFixed(1) + '%, waiting for a ' + (cfg.bouncePct ?? 2) + '% bounce off the low';
    S.buyAt = price * 1.01;
    return null;
  }
  if (cfg.dipFromHighPct) {
    if (S.needRecover && !S.lastStopPrice && S.closed?.[0]?.exit) S.lastStopPrice = S.closed[0].exit;
    if (cfg.rearmPct && S.needRecover && S.lastStopPrice) { // after a stop: don't buy the same falling knife again
      const back = S.lastStopPrice * (1 + cfg.rearmPct / 100);
      if (price < back) return 'After a stop loss: waiting for the price to climb back ' + cfg.rearmPct + '% (to $' + back.toPrecision(4) + ') before buying again';
      S.needRecover = false; log('Price recovered ' + cfg.rearmPct + '% from the stop. Buying is back on.');
    }
    if (cfg.require24hUp) {
      const ago = price24hAgo();
      if (!ago) return 'Collecting 24 hours of prices for the daily trend check';
      if (price <= ago) return '1-day trend down (price under where it was 24h ago)';
    }
    if (cfg.requireUptrend1h) {
      const up = uptrend1h(price);
      if (up !== true) return up || '1-hour trend not up yet';
    }
    const hi = high24();
    if (!hi) return 'Collecting price history';
    const buyAt = hi * (1 - cfg.dipFromHighPct / 100);
    S.buyAt = buyAt;
    const mcAt = mcapOf(buyAt, info);
    if (price > buyAt) return 'Waiting for a ' + cfg.dipFromHighPct + '% drop from the 24h high' + (mcAt ? ' (buys at about ' + k(mcAt) + ' market cap)' : '');
    return null;
  }
  if (!cfg.buyAtMcap) return 'No buy level set yet';
  const mc = mcapOf(price, info);
  if (!mc) return 'Market cap unknown';
  if (S.needRecover) {
    if (mc >= cfg.buyAtMcap * (1 + cfg.rearmPct / 100)) { S.needRecover = false; log('Price recovered above ' + k(cfg.buyAtMcap * (1 + cfg.rearmPct / 100)) + '. Buying is back on.'); }
    else return 'After a stop loss: waiting for it to climb back over ' + k(cfg.buyAtMcap * (1 + cfg.rearmPct / 100)) + ' first';
  }
  const stopMc = cfg.buyAtMcap * (1 - cfg.stopLossPct / 100);
  if (mc > cfg.buyAtMcap) return 'Waiting for market cap to drop to ' + k(cfg.buyAtMcap) + ' (now ' + k(mc) + ')';
  if (mc <= stopMc) return 'Under the stop level (' + k(stopMc) + '), won\'t buy a falling knife';
  return null;
}
// ---------- Loss reviews (owner, Dec 3): after every losing trade, watch the chart for 4 hours and write down why it
// lost and whether different settings would have made it green. Builds a per-coin record. It only SUGGESTS settings;
// real-money settings change only when the owner says yes.
const REVIEW_H = 4;
const LOSSFIX = process.env.LOSSFIX !== 'off'; // owner Dec 5 8:34 AM CT "Yes to all 3"
function startReview(t, p, why) {
  const kind = /^Rug/.test(why) ? 'rug' : /Crash|Freeze/.test(why) ? 'crash' : 'stop';
  S.reviews = (S.reviews || []).filter(r => !r.done || now() - r.at < 7 * 864e5).slice(-30);
  S.reviews.push({at: t.at, hours: Math.max(REVIEW_H, FOLLOW_H[p.thesis?.cls] || 0), entry: p.entry, exit: t.exit, lowIn: p.low ?? t.exit, highIn: p.peak, kind, why, ctx: p.ctx || null,
    maxAfter: t.exit, minAfter: t.exit, maxAt: t.at, minBeforeMax: t.exit, done: false});
  t.review = 'Checking what ' + cfg.coinName + ' does over the next ' + REVIEW_H + ' hours to see if other settings would have won…';
  // Quick lessons right at the sell (owner, Dec 3: "what if it buys it again after it lost?"). No timed block (owner's
  // no-cooldown rule); instead a re-buy before the full review needs stronger proof:
  //  - if the buy was made on weak signals, the confidence bar goes up now (the 4-hour review can relax it again)
  //  - while the review is open, it only buys back once the price is back above where it sold (recovering, not sliding)
  const T = S.tune || (S.tune = {notes: []}), c = p.ctx || {};
  if (c.conf != null && c.conf < 75) {
    const m = Math.min(75, Math.max(T.minConf || 0, c.conf + 10));
    if (m > (T.minConf || 0)) { S.reviews[S.reviews.length - 1].prevMinConf = T.minConf || 0; tuneLog('minConf', T.minConf, m, 'quick review right after a loss bought at confidence ' + c.conf, t.at); T.minConf = m; T.notes.unshift(new Date().toISOString().slice(5, 16).replace('T', ' ') + ' UTC: right after the loss: needs confidence ' + m + '+ (bought at ' + c.conf + ')'); T.notes = T.notes.slice(0, 8); }
  }
  // Targeted lessons (Dec 3 9:30 PM, ChatGPT 9:05 PM #36; CATE): a higher overall bar can still be reached with unrelated
  // points, so the weak PART of the buy is also checked directly next time. Each is logged in the tuning log.
  //  - bought while sellers outnumbered buyers -> the next buy of this coin needs more buyers than sellers (5 min)
  //  - bought a calm coin (per-bar swing under 1.2%) -> the next buy needs an hourly swing of 3.5%+ (room to beat ~3% costs)
  if (/more sellers than buyers/.test(c.confWhy || '') && !T.needBuyers) { tuneLog('needBuyers', false, true, 'lost after buying while sellers outnumbered buyers', t.at); T.needBuyers = true; T.notes.unshift(new Date().toISOString().slice(5, 16).replace('T', ' ') + ' UTC: next buy needs more buyers than sellers (this loss was bought with sellers ahead)'); }
  if (c.noise != null && c.noise < 1.2 && !(T.minSwing >= 3.5)) { tuneLog('minSwing', T.minSwing ?? null, 3.5, 'lost on a calm coin (' + c.noise.toFixed(2) + '% per bar)', t.at); T.minSwing = 3.5; T.notes.unshift(new Date().toISOString().slice(5, 16).replace('T', ' ') + ' UTC: next buy needs an hourly swing of 3.5%+ (this loss was a calm coin)'); }
  // lossbar-v1 (owner Dec 9 4:43 AM CT): the next buy of this coin (normal or momentum) needs confidence ABOVE the losing buy's
  // confidence (CLAUDIA lost at 91 and the old 4-h lesson only asked 90+). No cap. Env LOSS_BAR=off.
  if (LOSS_BAR && c.conf != null) { const m = Math.ceil(c.conf) + 1;
    if (m > (T.minConf || 0)) { tuneLog('minConf', T.minConf ?? null, m, 'loss bought at confidence ' + c.conf + ': next buy needs more than that', t.at); T.minConf = m; }
    if (m > (T.momMinConf || 0)) { tuneLog('momMinConf', T.momMinConf ?? null, m, 'loss bought at confidence ' + c.conf + ': next momentum buy needs more than that', t.at); T.momMinConf = m; }
    T.notes = T.notes || []; T.notes.unshift(new Date().toISOString().slice(5, 16).replace('T', ' ') + ' UTC: after the loss: next buy needs confidence ' + m + '+ (lost at ' + c.conf + ')'); T.notes = T.notes.slice(0, 8); }
  S.lossLock = {at: t.at, conf: c.conf ?? null, mom: !!p.mom, changed: !p.mom && (S.tuneLog || []).some(x => x.lossAt === t.at)}; // momentum losses: confidence lessons don't touch momentum buys, so wait for the 4-h lesson
  if (LOSSFIX) log(S.lossLock.changed ? 'Loss lesson applied at the sell: re-buys allowed under the changed settings.' : 'No lesson applied yet: no re-buy of ' + cfg.coinName + ' until the loss review changes something (4 h at most).');
  log('Quick loss review: a re-buy in the next ' + REVIEW_H + 'h needs the price back above ' + mcOrPx(t.exit) + (T.minConf ? ' and confidence ' + T.minConf + '+' : '') + '.');
}
// Review (Dec 3): every automatic tuning change is logged with old value, new value, reason, and later how the next
// trade of this coin turned out (filled in when that trade closes).
// One execution record per confirmed trade (review, Dec 3): decision price vs quote vs confirmed fill, fees, test-run
// result, provider and timings. Kept in S.execLog (last 200) and the decision log.
function execRecord(kind, decisionPrice, usdAmt, qty, r) {
  const t = S.lastSwapTiming || {}, fill = qty > 0 ? usdAmt / qty : null;
  const x = {at: now(), coin: cfg.coinName, kind, priceSrc: S.lastSwapTiming?.priceSrc ?? null, sig: r?.sig || null, decisionPrice, fill, qty, usd: usdAmt,
    fillVsDecisionPct: fill && decisionPrice ? (fill / decisionPrice - 1) * 100 : null, impactPct: t.priceImpactPct ?? null,
    feeLamports: r?.feeLamports ?? null, sim: t.sim ?? null, sentVia: t.sentVia ?? null, provider: t.rpc ?? null,
    triggerToQuoteMs: t.triggerToQuoteMs ?? null, quoteToSendMs: t.quoteToSendMs ?? null, sendToConfirmMs: t.sendToConfirmMs ?? null, totalMs: t.totalMs ?? null,
    rateLimited: t.rateLimited ?? 0, quotedOut: t.quotedOut ?? null, minOut: t.minOut ?? null};
  (S.execLog ||= []).unshift(x); S.execLog = S.execLog.slice(0, 200); decide('exec', x); return x;
}
function tuneLog(key, from, to, why, lossAt) {
  (S.tuneLog ||= []).unshift({at: now(), coin: cfg.coinName, key, from: from ?? null, to: to ?? null, why, lossAt: lossAt ?? null, outcome: null});
  S.tuneLog = S.tuneLog.slice(0, 100); decide('tune', S.tuneLog[0]);
}
function reviewGate(price) {
  const open = (S.reviews || []).filter(r => !r.done);
  const lvl = open.length ? Math.max(...open.map(r => r.exit)) : null;
  if (lvl && price < lvl) return 'Just lost on this coin: buys back only once it climbs above ' + mcOrPx(lvl) + ' where it sold (full review in progress)';
  if (S.lastLossAt && now() - S.lastLossAt < 30 * 60e3) { // the fading penalty only matters if confidence gates the buy
    const C = confidence(price, info), bar = Math.max(60, S.tune?.minConf || 0);
    if (C.score < bar) return `Just lost on this coin: confidence ${C.score} after the recent-loss penalty, needs ${bar}+ (a strong bounce can still clear it)`;
  }
  return null;
}
// ChatGPT #14/#16 (owner OK 1:45 PM CT): winners get a follow-up too. Did we capture a fair share, or sell too early?
// Follow-up length matches the trade type: scalp 2 h, intraday 4 h, day hold 24 h, swing 72 h. Research only.
const FOLLOW_H = {scalp: 2, intraday: 4, day: 24, swing: 72};
function startWinReview(t, p, why) {
  const cls = p.thesis?.cls || 'intraday';
  S.winReviews = (S.winReviews || []).filter(r => !r.done || now() - r.at < 7 * 864e5).slice(-30);
  S.winReviews.push({at: t.at, coin: cfg.coinName, cls, hours: FOLLOW_H[cls], entry: p.entry, exit: t.exit, peak: p.peak, why, maxAfter: t.exit, minAfter: t.exit, done: false});
}
function updateWinReviews(price) {
  for (const r of S.winReviews || []) {
    if (r.done) continue;
    r.maxAfter = Math.max(r.maxAfter, price); r.minAfter = Math.min(r.minAfter, price);
    if (now() - r.at < r.hours * 3.6e6) continue;
    r.done = true; const pc = v => Math.round((v / r.exit - 1) * 1000) / 10, gotPct = Math.round((r.exit / r.entry - 1) * 1000) / 10, bestPct = Math.round((Math.max(r.peak, r.maxAfter) / r.entry - 1) * 1000) / 10;
    r.result = {soldAtPct: gotPct, laterHighPct: pc(r.maxAfter), laterLowPct: pc(r.minAfter), endPct: pc(price), capturedOfBest: bestPct > 0 ? Math.round(gotPct / bestPct * 100) : null};
    r.text = 'Winner follow-up (' + r.hours + ' h): sold at ' + (gotPct >= 0 ? '+' : '') + gotPct + '%; afterwards it went ' + (pc(r.maxAfter) >= 0 ? 'up to +' : '') + pc(r.maxAfter) + '% and down to ' + pc(r.minAfter) + '% from our sale. ' + (pc(r.maxAfter) >= 10 ? 'Sold early: it kept running.' : pc(r.minAfter) <= -10 ? 'Good sale: it fell afterwards.' : 'Fair sale.');
    decide('win_review', {...r.result, cls: r.cls}); log(r.text);
  }
}
function updateReviews(price) {
  updateWinReviews(price);
  const L = S.lossLock;
  if (L && !L.changed) {
    if (!L.mom && (S.tuneLog || []).some(x => x.lossAt === L.at)) { L.changed = true; log('Loss review changed ' + cfg.coinName + '\'s settings: re-buys allowed again.'); }
    else if (now() - L.at >= 4 * 3.6e6) {
      const T = S.tune || (S.tune = {notes: []}), m = Math.min(90, Math.max((T.minConf || 0) + 5, (L.conf ?? 70) + 5));
      if (m > (T.minConf || 0)) { tuneLog('minConf', T.minConf ?? null, m, 'default lesson after a loss (no other change found)', L.at); T.minConf = m;
        T.notes.unshift(new Date().toISOString().slice(5, 16).replace('T', ' ') + ' UTC: default lesson after a loss: needs confidence ' + m + '+'); T.notes = T.notes.slice(0, 8); }
      if (L.mom) { T.momMinConf = Math.min(90, Math.max((T.momMinConf || 0) + 5, (L.conf ?? 55) + 5)); tuneLog('momMinConf', null, T.momMinConf, 'momentum loss: next momentum buy of this coin needs this confidence', L.at); }
      L.changed = true; log('Loss review (4 h): ' + cfg.coinName + ' now needs confidence ' + (T.minConf ?? m) + '+ to buy. Re-buys allowed again.');
    }
  }
  for (const r of S.reviews || []) {
    if (r.done) continue;
    if (price > r.maxAfter) { r.maxAfter = price; r.maxAt = now(); r.minBeforeMax = r.minAfter; }
    r.minAfter = Math.min(r.minAfter, price);
    if (now() - r.at >= (r.hours || REVIEW_H) * 3.6e6) { r.endPrice = price; finishReview(r); }
  }
}
function finishReview(r) {
  r.done = true;
  const pc = v => ((v / r.entry - 1) * 100), f = v => (v >= 0 ? '+' : '') + v.toFixed(0) + '%';
  const hi = pc(r.maxAfter), dip = pc(Math.min(r.lowIn, r.minBeforeMax)), low = pc(r.minAfter), ex = pc(r.exit);
  const c = r.ctx || {}, causes = [];
  if (r.kind === 'rug') causes.push('a rug warning (' + r.why.replace(/^Rug warning, sold right away: /, '') + ')');
  else if (r.kind === 'crash') causes.push('a sudden crash');
  else causes.push(r.why.toLowerCase());
  if (c.mktUp != null && c.mktUp < 40) causes.push('the whole market was falling (' + c.mktUp + '% of top coins up)');
  if (c.ch24h != null && c.ch24h < 0) causes.push('the coin was already down ' + f(c.ch24h) + ' on the day when bought');
  if (c.ch1h != null && c.ch1h <= 0) causes.push('it wasn\'t rising that hour');
  if (c.conf != null && c.conf < 60) causes.push('confidence was only ' + c.conf);
  let verdict, fix = null;
  if (hi >= 15) {
    const need = Math.ceil(-dip) + 2;
    if (need <= 25) { verdict = `It came back to ${f(hi)} later. A stop of −${need}% would have held it and the +15% sale would have made it green.`; fix = {stopPct: need}; }
    else verdict = `It came back to ${f(hi)} later, but only after dropping ${f(dip)} first: no sensible stop survives that. Buying again after it bounced would have caught it.`, fix = {rebuy: true};
  } else if (hi >= 0) verdict = `It got back to about where we bought (${f(hi)}) but not to +15%, so no stop setting would have made it a win. A better entry (lower) would have.`, fix = {entry: true};
  else verdict = `It kept falling (to ${f(low)} vs our sale at ${f(ex)}). Selling was right; a wider stop would have lost more.`;
  // Owner (Dec 3, 1:32 PM CT, D): never buy more of a losing trade, but learn whether it would have paid. Research only.
  { const fromExit = v => Math.round((v / r.exit - 1) * 1000) / 10, end = r.endPrice ?? r.minAfter;
    const kind = r.minAfter <= r.exit * 0.6 ? 'rug or collapse' : r.maxAfter >= r.entry ? 'shakeout (came back to the buy price)' : 'real decline';
    r.avgDown = {kind, endPct: fromExit(end), bestPct: fromExit(r.maxAfter), worstPct: fromExit(r.minAfter), research: true};
    (S.avgDownLog ||= []).unshift({at: r.at, coin: cfg.coinName, ...r.avgDown}); S.avgDownLog = S.avgDownLog.slice(0, 50);
    decide('avg_down_research', r.avgDown);
    verdict += ` Research only (no money moved): this looked like a ${kind}; buying more at the sell price would have been ${r.avgDown.endPct >= 0 ? '+' : ''}${r.avgDown.endPct}% after ${REVIEW_H} h (best ${r.avgDown.bestPct >= 0 ? '+' : ''}${r.avgDown.bestPct}%, worst ${r.avgDown.worstPct}%).`; }
  r.text = 'Why it lost: ' + causes.join('; ') + '. Afterwards: ' + verdict;
  r.fix = fix;
  const t = (S.closed || []).find(x => x.at === r.at); if (t) t.review = r.text;
  // per-coin record + a suggestion (never applied automatically)
  const done = (S.reviews || []).filter(x => x.done);
  const wider = done.filter(x => x.fix?.stopPct).map(x => x.fix.stopPct), right = done.filter(x => !x.fix).length;
  S.reviewStats = {losses: done.length, sellWasRight: right, widerStopWouldWin: wider.length, betterEntry: done.filter(x => x.fix?.entry).length, rebuy: done.filter(x => x.fix?.rebuy).length};
  S.suggestion = wider.length >= 2 && wider.length > right ? `Over ${done.length} losses, a wider stop (about −${Math.max(...wider)}%) would have won ${wider.length} of them. Suggest trying that for ${cfg.coinName} (needs your OK).`
    : right >= 2 && right >= done.length / 2 ? `Over ${done.length} losses, selling was right ${right} times (the coin kept falling). Current stop looks right for ${cfg.coinName}.`
    : done.length >= 3 && S.reviewStats.betterEntry >= 2 ? `${cfg.coinName} often comes back only to break-even after a loss: buying lower (a deeper pullback) would help.` : null;
  // Owner (Dec 3): use each review to tune THIS coin's settings for its next buy. Clear, bounded fixes apply on their
  // own (stop never wider than -10%, first sale never under +10%, confidence bar never over 75). Anything bigger is
  // written as a suggestion for the owner.
  const T = S.tune || (S.tune = {notes: []}), ask = [];
  const before = {stopPct: T.stopPct, tp1: T.tp1, minConf: T.minConf};
  const note = m => { T.notes.unshift(new Date().toISOString().slice(5, 16).replace('T', ' ') + ' UTC: ' + m); T.notes = T.notes.slice(0, 8); log('Tuned ' + cfg.coinName + ': ' + m);
    for (const k of ['stopPct', 'tp1', 'minConf']) if (T[k] !== before[k]) { tuneLog(k, before[k], T[k], m, r.at); before[k] = T[k]; } };
  if (fix?.stopPct) {
    if (fix.stopPct <= 10) { if (!T.stopPct || fix.stopPct > T.stopPct) { T.stopPct = fix.stopPct; note(`stop set to −${fix.stopPct}% (a −${fix.stopPct}% stop would have held and won)`); } }
    else ask.push(`a −${fix.stopPct}% stop (past the −10% limit)`);
  }
  const upIn = pc(r.highIn);
  if (upIn >= 10 && upIn < (T.tp1 ?? 15)) { const tp = Math.max(10, Math.floor(upIn) - 1); T.tp1 = tp; note(`first sale moved to +${tp}% (it reached +${upIn.toFixed(0)}% and then turned into a loss)`); }
  if (fix?.stopPct && r.prevMinConf != null && T.minConf > r.prevMinConf) { T.minConf = r.prevMinConf || undefined; note('confidence bar back to ' + (T.minConf || 'normal') + ' (the entry was fine; the stop was the problem)'); }
  if (!fix?.stopPct && c.conf != null && c.conf < 75) {
    const m = Math.min(75, Math.max(T.minConf || 0, c.conf + 10));
    if (m > (T.minConf || 0)) { T.minConf = m; note(`needs confidence ${m}+ to buy (this loss was bought at ${c.conf})`); }
  }
  if (fix?.rebuy) ask.push('buying again after a bounce');
  T.asks = [...new Set([...ask, ...(T.asks || [])])].slice(0, 3);
  if (T.asks.length) S.suggestion = (S.suggestion ? S.suggestion + ' ' : '') + 'Bigger change to consider (needs your OK): ' + T.asks.join(', ') + '.';
  log('Loss review: ' + r.text);
}
// Owner (Dec 3, 1:32 PM CT, C): stops and targets sized to the coin's normal swing on the trade's own timeframe,
// never past -10%. Range = median high-to-low of the last 20 bars: 5-min (scalp), 1 h (intraday), 4 h (day hold),
// daily (swing). Stop 2.5x / 1.5x / 1.2x / 1x that range (3-10%); the half-gain lock arms at 1x (min 4%); the first
// third sells at 2x (min 8%). Lock arms at +8% at the latest. Trades without a saved plan (bought before 1:30 PM Dec 3) count as intraday.
const VP = {scalp: {stop: 2.5, arm: 2, tp: 4}, intraday: {stop: 1.5, arm: 1, tp: 2}, day: {stop: 1.2, arm: 1, tp: 2}, swing: {stop: 1, arm: 1, tp: 2}};
function barRange(cls) {
  if (cls === 'scalp') return noisePct();
  const h1 = S.bars?.h1 || [], med = bs => { if (bs.length < 6) return null; const r = bs.slice(-20).map(b => (b[1] / b[2] - 1) * 100).sort((a, c) => a - c); return r[r.length >> 1]; };
  if (cls === 'intraday') return med(h1);
  if (cls === 'day') { const h4 = []; for (const [t, h, l, c] of h1) { const kk = Math.floor(t / 1.44e7), b = h4[h4.length - 1]; if (b && b[4] === kk) { b[1] = Math.max(b[1], h); b[2] = Math.min(b[2], l); } else h4.push([t, h, l, c, kk]); } return med(h4); }
  return med(S.bars?.d1 || []);
}
function setVolPlan(p, price) {
  const cls = p.thesis?.cls || 'intraday', rg = barRange(cls); if (!rg) return; // no candles yet: try again next step
  const m = VP[cls], stopPct = Math.min(10, Math.max(3, m.stop * rg)), arm = Math.min(8, Math.max(4, m.arm * rg)), tp1 = Math.min(15, Math.max(8, m.tp * rg)); // ChatGPT/owner (1:42 PM): the profit lock arms at +8% and the first third sells at +15% at the latest
  const stop = p.entry * (1 - stopPct / 100), protectedNow = (p.stopFloor || 0) >= p.entry || p.locked || p.half;
  const old = p.stopFloor;
  p.vp = {cls, range: Math.round(rg * 100) / 100, stopPct: Math.round(stopPct * 10) / 10, arm: Math.round(arm * 10) / 10, tp1: Math.round(tp1 * 10) / 10, at: now(), legacy: !p.thesis};
  // Owner + ChatGPT (Dec 3, 1:42 PM CT): an EXISTING open trade's stop is never widened (it can only move up).
  // A NEW trade (saved plan, under 10 min old) gets the swing-sized stop, still capped at -10%.
  const fresh = p.thesis && now() - p.at < 10 * 60e3;
  if (!protectedNow && !(S.tune?.stopPct) && !p.swStop && stop < price) p.stopFloor = fresh ? Math.max(stop, p.minStop || 0) : Math.max(p.stopFloor || 0, stop);
  log('Exit plan sized to ' + cfg.coinName + '\'s normal ' + cls + ' swing (' + p.vp.range + '% per bar): stop ' + mcOrPx(p.stopFloor) + ' (' + ((p.stopFloor / p.entry - 1) * 100).toFixed(1) + '%' + (old && Math.abs(old - p.stopFloor) > 1e-12 ? ', was ' + ((old / p.entry - 1) * 100).toFixed(1) + '%' : '') + '), profit lock from +' + p.vp.arm + '%, a third at +' + p.vp.tp1 + '%.');
  decide('vol_plan', {...p.vp, stopFloor: p.stopFloor, oldStop: old});
}
// minloss-v1 (Dec 4 ~6:05 PM CT, owner: "stop selling losses less than $5 ... we are losing money by not waiting"):
// a sale that would book a loss is held back while the whole trade is down less than MIN_LOSS_SELL_USD. Always sells:
// a 40%+ crash in 15 s, freeze authority, and rug flags for mint authority, freeze, Jupiter "suspicious", dev selling.
const RUG_WAIT = true, RUG_WAIT_MIN = Number(process.env.RUGWAIT_MIN ?? 10); // rug10-v1 (env only for engine tests)
const MINNET_USD = Number(process.env.MINNET_USD ?? process.env.MINPROFIT_USD ?? 1);
const MIN_PROFIT_SELL_USD = Number(process.env.MINPROFIT_USD ?? 1); // env only for engine tests (MINPROFIT_USD=0)
// minloss-new-off (owner Dec 8 8:32 AM CT "Yes" to turning off the 25% minimum loss, then 8:33 "don't do that right now for the open
// trades"): NEW buys carry noMinLoss and sell at their normal stop; trades open before this keep the 25% minimum loss.
// Adopted/re-found trades keep it too. Env MINLOSS_NEW=on restores the minimum for new buys.
const MINLOSS_NEW_OFF = process.env.MINLOSS_NEW !== 'on';
const MIN_HOLD_MIN = Number(process.env.MINHOLD_MIN ?? 15); // env only for engine tests (MINHOLD_MIN=0)
// minloss-size-v1 (owner Dec 5 9:05 AM CT: "a purchase under five dollars DON'T sell it for a loss unless it's one dollar"):
// MINLOSS_MODE flat = $5 for every trade (live until the owner picks); small = under $5 in -> $1, else $5;
// scaled = 25% of the money in, at least $1, at most $5. Engine tests set MINLOSS_USD=0 (no hold at all).
const MINLOSS_MODE = process.env.MINLOSS_MODE || 'scaled'; // owner Dec 5 9:20 AM CT "25%"
function minLossUsdFor(capIn) {
  if (!(MIN_LOSS_SELL_USD > 0)) return 0;
  if (MINLOSS_MODE === 'small') return capIn < 5 ? Math.min(1, MIN_LOSS_SELL_USD) : MIN_LOSS_SELL_USD;
  if (MINLOSS_MODE === 'scaled') return Math.max(1, Math.min(MIN_LOSS_SELL_USD, 0.25 * (capIn || 0)));
  return MIN_LOSS_SELL_USD;
}
const MIN_LOSS_SELL = true, MIN_LOSS_SELL_USD = Number(process.env.MINLOSS_USD ?? 5), // env only for engine tests of the old stops (MINLOSS_USD=0)
  MINLOSS_VERSION = 'minloss-v1';
const PART1 = process.env.PART1 !== 'off'; // part1-v1
const MINNET2 = process.env.MINNET2 !== 'off', PROFIT_EXIT_RE = /locked in gain|profit floor|^Trail after \+4%|keep-half|keeps half|half of (its|the) best|Half-gain|^Runner|Rising stop|Momentum profit lock|Momentum trailing|break-even/i;
const HARD_EXIT_RE = /^Crashed|^Freeze authority|mint authority|freeze authority|suspicious|dev wallet selling/i;
// ownerbuy-v1: an owner limit buy follows only the owner's plan (stop, half, trail, all-out level); danger exits still sell
// at once. The bot's other holds (minimum profit/loss, 30-min hold, keep-half) don't apply to it.
function ownerPlanExit(p, price, prev, info) {
  const P = p.ownerPlan, raw = exitReasonRaw(p, price, prev, info);
  // ownerstop-v1 (owner Dec 11 9:25 PM CT "Move it to 8.0"): an owner trade's stop can be moved by MC in bot/buyat.json (stopMc
  // on the same id). Checked once a minute; the price level comes from the coin's current price/MC ratio.
  if (now() - (P.stopMcAt || 0) > 60e3) { P.stopMcAt = now();
    try { const o = (JSON.parse(fs.readFileSync(new URL('./buyat.json', import.meta.url), 'utf8')) || []).find(x => x && x.id === P.id && x.stopMc > 0);
      const mc = mcapOf(price, info); if (o && mc > 0 && P.stopMc !== o.stopMc) { P.stop = o.stopMc * price / mc; P.stopMc = o.stopMc; P.stopPct = +((1 - P.stop / p.entry) * 100).toFixed(1); log('Owner moved the stop: now ' + mcM(o.stopMc) + ' MC (' + (-P.stopPct) + '% from the buy).'); decide('ownerstop_move', {id: P.id, stopMc: o.stopMc, stop: P.stop}); } } catch (e) {} }
  if (raw && HARD_EXIT_RE.test(String(raw[0] || ''))) return raw;
  // owner plan 'beAfterHalf' (MEW Dec 11): once half is sold the stop moves up to the buy price (break-even).
  if (p.half && P.be && P.stop < p.entry) { P.stop = p.entry; P.stopPct = 0; log('Owner plan: half sold, stop moved to break-even (' + mcOrPx(p.entry) + ').'); }
  if (price <= P.stop) return ['Stop loss (owner plan ' + (P.stopMc ? mcM(P.stopMc) + ' MC, -' : '-') + P.stopPct + '%, ' + ((price / p.entry - 1) * 100).toFixed(1) + '% at sale)', true];
  if (P.allPx && price >= P.allPx) return ['Owner plan: sold the rest at ' + mcM(P.allMc) + ' MC', false];
  if (!p.half && P.halfPx && price >= P.halfPx) return ['Owner plan: took half at ' + mcM(P.halfMc) + ' MC', false, 0.5];
  if (p.half) { const pk = Math.max(p.peak || p.entry, price); if (price <= pk * (1 - P.trailPct / 100)) return ['Owner plan: trailing stop (' + P.trailPct + '% under the best)', false]; }
  return null;
}
// dbo-live-v1 exits (the backtest's rule, 98 trades): hard stop at the signal's stop price; once the trade has been +15%
// (a high confirmed by two readings) the floor is break-even +1.5%; sells ALL at +30%. Danger exits stay instant. No
// keep-half, trail4, conf80, step-adds, minimum-profit/loss or minimum-hold rules on this type.
function dboExit(p, price, prev, info) {
  const D = p.dbo, raw = exitReasonRaw(p, price, prev, info);
  if (raw && (HARD_EXIT_RE.test(String(raw[0] || '')) || /^(Rug warning|Crashed|Freeze)/.test(String(raw[0] || '')))) return raw;
  if (prev) D.peak = Math.max(D.peak || p.entry, Math.min(price, prev));
  if (price >= p.entry * (1 + D.tpAll)) return ['Breakout target: sold all at +' + ((price / p.entry - 1) * 100).toFixed(1) + '% (goal +' + Math.round(D.tpAll * 100) + '%)', true];
  if (!D.beOn && D.peak >= p.entry * (1 + D.beAt)) { D.beOn = now(); log('Breakout trade was up ' + Math.round(D.beAt * 100) + '%: the stop is now break-even +' + (D.be * 100).toFixed(1) + '%.'); decide('dbo_be', {peak: D.peak}); }
  const stop = D.beOn ? Math.max(D.stopPx, p.entry * (1 + D.be)) : D.stopPx; p.stopFloor = stop;
  if (price <= stop) return [D.beOn ? 'Breakout break-even floor (+' + (D.be * 100).toFixed(1) + '%)' : 'Breakout stop (' + ((price / p.entry - 1) * 100).toFixed(1) + '% at sale, stop ' + ((stop / p.entry - 1) * 100).toFixed(1) + '%)', true];
  return null;
}
function exitReason(p, price, prev, info) {
  // sellnow-v1 (owner Dec 7): a sale the owner asked for in words (bot/sellnow.json, committed by Claude) goes through every
  // hold rule (minimum profit, minimum loss, weekly-low hold). Only trades opened before the request are sold.
  if (p.ownerSell) return ['Owner asked to sell now', true];
  if (p.ownerPlan) return ownerPlanExit(p, price, prev, info);
  if (p.dbo) return dboExit(p, price, prev, info); // dbo-live-v1: its own tested exits only, no holds
  let r0 = exitReasonRaw(p, price, prev, info);
  // wkstop-v1 (owner Dec 5 9:19 AM CT "Yes to all"): trades bought from now on hold through ordinary stop-outs while the
  // price is above the coin's weekly low (or -30%, whichever is closer); breaking that level sells. Danger exits stay instant.
  // wkstop-off (owner Dec 8 6:52 AM CT "Ok move it to the best option" = sell at the stop; replay of 15 losers: stop -$23.78
  // vs this hold -$31.53): the weekly-low hold is off for open trades too. Env WKSTOP=on brings it back.
  if (WKSTOP && p.wkStop && price < p.entry) {
    if (price <= p.wkStop.level) { if (!r0 || !HARD_EXIT_RE.test(String(r0[0] || ''))) r0 = ['Weekly-low stop (' + ((p.wkStop.level / p.entry - 1) * 100).toFixed(0) + '%: ' + (p.wkStop.byLow ? 'broke its 7-day low' : 'the -30% limit') + ')', false]; }
    else if (r0 && !HARD_EXIT_RE.test(String(r0[0] || '')) && /stop|support/i.test(String(r0[0] || '')) && !/^Add trail/.test(String(r0[0]))) {
      if (now() - (p.wkSaid || 0) > 15 * 60e3) { p.wkSaid = now(); log('Holding instead of selling (' + r0[0] + '): waiting for it to come back unless it breaks ' + mcOrPx(p.wkStop.level) + ' (7-day low or -30%).'); }
      decide('wkstop_hold', {why: r0[0], level: p.wkStop.level}); r0 = null;
    }
  }
  // keephalf-v1 (owner Dec 7 6:33 AM CT "go ahead and put on live on real money right now"): once a trade has been up 10%
  // (momentum and normal trades alike), it sells if the price falls back to half of its best gain (peak +10% -> sells at +5%,
  // peak +40% -> sells at +20%). It only adds a floor: every other exit rule still works as before, whichever comes first.
  if (!r0 && KEEPHALF && p.entry > 0) {
    const pkPx = p.mom ? (p.mom.peak || p.entry) : (p.peak || p.entry), pk = (pkPx / p.entry - 1) * 100;
    // only while still at a gain (over break-even +1.5%): a trade already under that is left to the normal rules, so this
    // rule can never turn into a loss-sale (e.g. an open trade whose old peak was +10% but is now under its buy price)
    p.keepHalfLine = pk >= KEEPHALF_AT ? +(KEEPHALF_FRAC * pk).toFixed(1) : null;
    if (pk >= KEEPHALF_AT && price <= p.entry * (1 + KEEPHALF_FRAC * pk / 100) && price > p.entry * 1.015) {
      p.keepHalfSell = {at: now(), peakPct: +pk.toFixed(1), pct: +((price / p.entry - 1) * 100).toFixed(1)};
      decide('keephalf_sell', p.keepHalfSell);
      r0 = ['Keep-half lock (keeps half of the +' + pk.toFixed(0) + '% peak gain)', true];
    }
  }
  // trail4-v1 (owner Dec 8 8:18 PM CT "Change it ... Set it up and turn it on", after the 56-trade replay: +$16.48 vs real):
  // once a trade has been up 4% (momentum peak too), it can't sell under break-even (+1.5%) and trails its best price by
  // 7-20%, sized to the coin's swing (its stop distance at the buy). Only adds a floor; every other exit still works.
  // It is a protective exit, so the $1 minimum-profit / 15-min / minimum-loss holds don't block it. Env TRAIL4=off.
  if (!r0 && TRAIL4 && p.entry > 0) {
    const pkPx = Math.max(p.peak || p.entry, p.mom?.peak || 0), pk = (pkPx / p.entry - 1) * 100;
    if (pk >= TRAIL4_AT) {
      if (p.t4trail == null && price > p.entry * BE_FLOOR) { const sd = Number(p.thesis?.stopDistancePct); p.t4trail = Math.max(7, Math.min(20, Number.isFinite(sd) && sd > 0 ? sd : 10)); log('Up ' + pk.toFixed(1) + '%: stop now never under the profit floor (' + BE_LBL + ') and trails ' + p.t4trail + '% under the best price.'); }
      const stop = p.t4trail == null ? null : Math.max(p.entry * BE_FLOOR, pkPx * (1 - p.t4trail / 100)); p.t4stop = stop; // arms only while above break-even (an open trade already under it keeps its normal rules)
      if (stop != null && price <= stop) { decide('trail4_sell', {peakPct: +pk.toFixed(1), trail: p.t4trail, pct: +((price / p.entry - 1) * 100).toFixed(1)}); r0 = [(stop > p.entry * (BE_FLOOR + 0.005) ? 'Trail after +4% (' + p.t4trail + '% under the best, locked in gain)' : 'Trail after +4%: profit floor (' + BE_LBL + ')'), true]; }
    }
  }
  // stepadd-v1: each $10 add keeps its own 20% trailing stop (sells only that add's coins). A whole-trade exit wins.
  let r = r0;
  if (!r && CONF80X && p.conf80 && p.cfLowSince && now() - p.cfLowSince >= CONF80_MIN * 60e3 && price < p.entry) { decide('conf80_exit', {conf: S.confidence, pct: +((price / p.entry - 1) * 100).toFixed(1)}); r = ['Stop loss (confidence ' + S.confidence + ', under ' + CONF80_EXIT + ' for ' + CONF80_MIN + '+ min; ' + ((price / p.entry - 1) * 100).toFixed(1) + '% at sale)', true]; }
  if (!r && p.tranches?.length) for (const t of p.tranches) { t.peak = Math.max(t.peak || t.px, price);
    if (price <= t.peak * (1 - STEPADD_TRAIL / 100) && t.qty > 0 && t.qty < p.qty * 0.999) {
      const tn = t.qty * (price * 0.992 - (t.px || p.entry)) - 0.1; // part1-v1: that add's own profit after fees
      if (PART1 && tn < MINNET_USD) { if (now() - (t.part1Said || 0) > 10 * 60e3) { t.part1Said = now(); log('Holding the add instead of selling it: it would net about ' + usd(tn) + '; every profit sale needs $' + MINNET_USD + '+ (the add now rides with the whole trade).'); } continue; }
      return ['Add trail (' + STEPADD_TRAIL + '% under its best, sells that add only)', false, t.qty / p.qty]; } }
  const whole = p.qty * price + (p.outSoFar || 0) - (p.capIn ?? p.cost) - 0.1; // after ~$0.10 sell costs
  if (MIN_PROFIT_SELL_USD > 0 && whole >= MIN_PROFIT_SELL_USD && !p.hit1) { p.hit1 = now(); decide('minprofit_reached', {pnl: whole}); } // owner: "once it hits $1 the normal selling rules kick in"
  // part1-v1 (owner Dec 10 11:46 AM CT "it should only activate if the profit is gonna be one dollar ... even on the extra buys one dollar
  // to sell minimum"): a PARTIAL profit sale (third off, keep-half part, add trail) must net $1+ on the coins it sells; otherwise held.
  if (PART1 && r && r[2] && r[2] < 0.999 && MINNET_USD > 0 && !HARD_EXIT_RE.test(String(r[0] || '')) && !/^Owner asked|^Stop loss/.test(String(r[0] || ''))) {
    const pn = r[2] * p.qty * (price * 0.992 - p.entry) - 0.1;
    if (pn < MINNET_USD) { if (now() - (p.part1Said || 0) > 10 * 60e3) { p.part1Said = now(); log('Holding instead of a partial sale (' + r[0] + '): that part would net about ' + usd(pn) + '; every profit sale needs $' + MINNET_USD + '+.'); } decide('part1_hold', {why: r[0], net: +pn.toFixed(2)}); return null; }
  }
  if (!r || !MIN_LOSS_SELL) return r;
  // minprofit-v1 (owner 6:08 PM CT: "profit should wait until at least $1 before sells"; 6:09: "once it hits $1 then the selling
  // rules normal will kick into place"): until the trade has once been up $1 after costs (p.hit1), a gain-sale is held. Old note: a sale that would
  // book a gain under MIN_PROFIT_SELL_USD (after ~$0.10 sell costs) is held, protective locks included. If the price then
  // falls, the loss rules below decide. Danger exits still sell at once.
  // minnet1-v1 (owner Dec 9 6:04 PM CT "don't sell unless we're gonna profit at least one dollar after all the fees"): a sale
  // that would end in a gain of less than $1 after all fees (buy cost already in, ~$0.10 network + ~0.8% sell slippage) is held,
  // profit floors and trails included. If the price falls into a loss, the normal loss rules (stop, -12% min) decide.
  // Danger exits and owner sales still sell at once. Env MINNET_USD=0 turns it off.
  const netEst = whole - 0.008 * p.qty * price;
  // minnet2-v1 (owner Dec 10 12:08 AM CT, LEAN sold +$0.02 after +4.2%, NIO +$0.09 after +7.6%: "We can't let that happen. How about
  // instead of market sell to lock in gains it start a trailing stop loss so it has room to climb again"): a PROFIT-LOCK exit (floor,
  // trail, keep-half, break-even, runner) that would net under $1 is held even when a dip puts it at break-even or a small loss;
  // the trailing stop stays on and sells once a sale would net $1+. Below that only the real loss stop (the trade's own swing stop,
  // -18% by default) or a danger exit sells. Env MINNET2=off.
  if (MINNET2 && MINNET_USD > 0 && netEst < MINNET_USD && PROFIT_EXIT_RE.test(String(r[0] || '')) && !HARD_EXIT_RE.test(String(r[0] || ''))) {
    const lossLvl = p.entry * (1 - (p.swStop?.pct ?? 18) / 100);
    if (price > lossLvl) {
      if (now() - (p.minNet2Said || 0) > 10 * 60e3) { p.minNet2Said = now(); log('Holding instead of selling (' + r[0] + '): it would net about ' + usd(netEst) + '; profit locks wait for $' + MINNET_USD + '+ after fees. Only the loss stop (' + ((lossLvl / p.entry - 1) * 100).toFixed(0) + '%) or a danger exit sells below that.'); }
      decide('minnet2_hold', {why: r[0], net: +netEst.toFixed(2)}); return null;
    }
    r = ['Stop loss (' + ((price / p.entry - 1) * 100).toFixed(1) + '% at sale, loss stop ' + ((lossLvl / p.entry - 1) * 100).toFixed(0) + '%)', true];
  }
  if (MINNET_USD > 0 && netEst >= 0 && netEst < MINNET_USD && !HARD_EXIT_RE.test(String(r[0] || '')) && !/^Owner asked/.test(String(r[0] || ''))) {
    if (now() - (p.minNetSaid || 0) > 10 * 60e3) { p.minNetSaid = now(); log('Holding instead of selling (' + r[0] + '): it would net only about ' + usd(netEst) + ' after all fees; sales need $' + MINNET_USD + '+ profit or a loss-rule exit.'); }
    decide('minnet_hold', {why: r[0], net: +netEst.toFixed(2)}); return null;
  }
  if (/^Trail after \+4%/.test(String(r[0] || ''))) return r; // trail4-v1 is protective: no profit/age/minimum-loss holds
  if (MIN_PROFIT_SELL_USD > 0 && !p.hit1 && whole >= 0 && !HARD_EXIT_RE.test(String(r[0] || ''))) {
    if (now() - (p.minProfSaid || 0) > 10 * 60e3) { p.minProfSaid = now(); log('Holding instead of selling (' + r[0] + '): the gain is only ' + usd(whole) + ' after costs; profit sales start once the trade has been up $' + MIN_PROFIT_SELL_USD + '.'); }
    decide('minprofit_hold', {why: r[0], pnl: whole}); return null;
  }
  // minhold-v1 (owner, Dec 4 ~6:07 PM CT: "don't sell for a minimum of like 30 minutes"): no loss-sale in the first
  // MIN_HOLD_MIN minutes after the buy (same danger exits still sell at once). Profit sales are not held back.
  const young = now() - p.at < MIN_HOLD_MIN * 60e3;
  if (young && whole < 0 && !HARD_EXIT_RE.test(String(r[0] || ''))) {
    if (now() - (p.minHoldSaid || 0) > 10 * 60e3) { p.minHoldSaid = now(); log('Holding instead of selling (' + r[0] + '): the trade is only ' + Math.round((now() - p.at) / 60e3) + ' min old; loss-sales wait ' + MIN_HOLD_MIN + ' min after a buy.'); }
    decide('minhold_hold', {why: r[0], pnl: whole, ageMin: Math.round((now() - p.at) / 60e3)}); return null;
  }
  const minLossUsd = p.noMinLoss ? 0 : minLossUsdFor(p.capIn ?? p.cost); // minloss-new-off: trades bought from Dec 8 ~8:40 AM CT have no minimum loss
  if (minLossHolds(whole, r[0], minLossUsd, HARD_EXIT_RE)) {
    if (now() - (p.minLossSaid || 0) > 10 * 60e3) { p.minLossSaid = now(); log('Holding instead of selling (' + r[0] + '): the trade is down ' + usd(-whole) + ', under the $' + minLossUsd.toFixed(2) + ' loss you set before a loss-sale.'); }
    decide('minloss_hold', {why: r[0], pnl: whole, v: MINLOSS_VERSION}); return null;
  }
  return r;
}
function exitReasonRaw(p, price, prev, info) {
  const ch = (price / p.entry - 1) * 100;
  if (p.forceExit && !p.ltp) return [p.forceExit, true]; // Job 1c: the rest of a sale that waited for the limit order's cancel
  // Dec 3 8:55 PM (FLOAT 8:05 PM and PQC 6:24 PM): both profit locks were armed by ONE price spike that the next reading
  // erased (FLOAT jumped +5.5% in one step, peak +7.1% -> lock +3.6% -> sold 3 s later). A jump of more than 4% in a single
  // step now counts for the high only up to the coin's normal per-bar swing (1.5-4%) until the next reading confirms it (if the price stays up, the next step
  // counts in full). The raw high is kept separately. Existing stops are never lowered; this only keeps a one-tick spike
  // from arming a profit lock.
  p.rawPeak = Math.max(p.rawPeak ?? p.peak, price);
  { const cap = 1 + Math.max(1.5, Math.min(4, Number(p.vp?.range) || 4)) / 100; p.peak = Math.max(p.peak, prev ? Math.min(price, prev * cap) : price); } p.low = Math.min(p.low ?? p.entry, price);
  if (prev && price / prev - 1 <= -0.4) return ['Crashed ' + Math.round((1 - price / prev) * 100) + '% in 15 seconds (rug?)', true];
  if (info && info.freezeOff === false) return ['Freeze authority turned on (danger)', true];
  const red = rugFlags(info, Math.max(1, (now() - p.at) / 60e3));
  // rug10-v1 (owner, Dec 4 ~6:13 PM CT: "the rug check has sold falsely so no rug check until 10 minutes"): while holding,
  // a soft rug warning (liquidity, heavy selling, holders, big wallets) must stay on for RUG_WAIT_MIN minutes in a row
  // before it sells. Mint/freeze authority, Jupiter "suspicious" and dev-wallet selling still sell at once, and so do
  // a 40% crash in 15 s and the freeze check above.
  if (red) {
    const hard = red.filter(f => HARD_EXIT_RE.test(f));
    if (hard.length || !RUG_WAIT) return ['Rug warning, sold right away: ' + red.join('; '), true];
    p.softRugSince ||= now();
    if (now() - p.softRugSince >= RUG_WAIT_MIN * 60e3) return ['Rug warning (held ' + RUG_WAIT_MIN + ' min): ' + red.join('; '), true];
    if (!p.softRugSaid || now() - p.softRugSaid > 5 * 60e3) { p.softRugSaid = now(); log('Rug warning seen (' + red.join('; ') + '): waiting ' + RUG_WAIT_MIN + ' min to see if it holds before selling.'); }
    decide('rug_wait', {flags: red, sinceMin: Math.round((now() - p.softRugSince) / 60e3)});
  } else if (p.softRugSince) { p.softRugSince = 0; log('Rug warning cleared before ' + RUG_WAIT_MIN + ' min: no sale.'); }
  if (p.mom) { // momentum trade (mom-v2): starting stop, break-even once +10%, then a 20% trailing stop once +20%. No cap, no thirds, no adds.
    if (prev) p.mom.peak = Math.max(p.mom.peak || p.entry, Math.min(price, prev)); // a high counts once two price readings in a row reach it (one bad print can't raise the stop)
    const st = momStopNow({entry: p.entry, stop: p.mom.stop, peak: p.mom.peak || p.entry, keep: MOM_KEEP});
    if (st > p.stopFloor) p.stopFloor = st;
    const kl = momKeepLevel({entry: p.entry, peak: p.mom.peak || p.entry, on: MOM_KEEP});
    if (price <= p.stopFloor && kl > 0 && p.stopFloor <= kl * 1.0001) return ['Momentum profit lock (keeps ' + Math.round(MOM_KEEP_FRAC * 100) + '% of the +' + ((p.mom.peak / p.entry - 1) * 100).toFixed(0) + '% peak gain)', true];
    if (price <= p.stopFloor) return [p.stopFloor >= p.entry * (1 + MOM_TRAIL_AT / 100) * (1 - MOM_TRAIL_PCT / 100) && p.mom.peak >= p.entry * (1 + MOM_TRAIL_AT / 100) ? 'Momentum trailing stop (' + MOM_TRAIL_PCT + '% under the peak of +' + ((p.mom.peak / p.entry - 1) * 100).toFixed(0) + '%)' : p.stopFloor >= p.entry ? 'Momentum break-even stop' : 'Momentum stop (' + ((p.stopFloor / p.entry - 1) * 100).toFixed(1) + '%)', true];
    return null;
  }
  // Owner (Dec 3, 1:32 PM CT, C): sell early when the trade's reason is gone. The trade's own timeframe score has to
  // fall 30+ points from the buy to under 40, while the price is under the buy, for 3 minutes in a row.
  { const cls = p.thesis?.cls, e = cls ? p.thesis.tf?.[cls] : null, n = cls && S.tfConf ? S.tfConf[cls] : null;
    // DISPLAY ONLY for now (owner + ChatGPT, 1:42 PM CT): shown as a warning on the dashboard, never sells by itself.
    if (e != null && n != null && e - n >= 30 && n < 40 && price < p.entry && now() - p.at > 10 * 60e3) { p.crashSince ||= now(); if (now() - p.crashSince >= 3 * 60e3 && !p.confCrash) { p.confCrash = {at: now(), cls, from: e, to: n}; log('Warning (display only): ' + cls + ' confidence fell from ' + e + ' to ' + n + ' while the trade is under its buy price. Not selling on this yet.'); decide('conf_crash_warning', p.confCrash); } }
    else { p.crashSince = 0; p.confCrash = null; } }
  // Owner (Dec 2): no tiny take-profits ("+4 cents isn't making us any money"). Profit-taking sells only happen once the
  // trade is up a real dollar amount: at least $1, or 10% of what was put in if bigger. Stops and rug exits are unchanged.
  const gainUsd = p.qty * price - p.cost - 0.1; // after ~sell costs
  const minGain = cfg.minProfitUsd ?? Math.max(1, p.cost * 0.1);
  const bigEnough = gainUsd >= minGain;
  if (p.minStop && price <= p.minStop) return ['Stop at break-even after adding to the trade', true];
  // Owner (Dec 3, 4:12 AM CT): one exit plan for every bot, so a typical win is bigger than a typical loss.
  //  - stop just under support, never wider than -10%
  //  - once the trade has been up 8%, the stop moves to break-even
  //  - sell a third at +15% (when that's a real amount), the rest trails 12% under its high, never under break-even
  // Open trades switch over only if they're above -10% right now (switching must never force an instant loss-sell).
  if (p.rules !== 2 && !p.mom && price > p.entry * 0.9) {
    p.rules = 2; p.peak = price; // count highs from the switch on, so an old high can't trigger an instant break-even sell
    const sup = p.bounce ? p.bounce.sup : levelsAt(p.entry)?.sup?.v;
    const supStop = sup && sup < p.entry ? sup * 0.97 : 0;
    const T = S.tune || {};
    // per-coin tuning from loss reviews (owner, Dec 3): a tuned stop replaces the support stop, never past -10%
    // Review fix 1 (Dec 3): a support stop that sits inside the coin's normal swing is moved down to 2.5x the swing
    // (still never wider than -10%), so ordinary noise doesn't stop the trade out.
    const cap = stopCap(p), nz = noisePct(), noiseStop = nz ? p.entry * (1 - Math.min(cap, 2.5 * nz) / 100) : 0;
    const baseStop = supStop < price ? supStop : 0, sized = baseStop && noiseStop ? Math.min(baseStop, noiseStop) : (baseStop || noiseStop);
    p.noisePct = nz;
    p.stopFloor = T.stopPct ? Math.max(p.entry * (1 - Math.min(cap, p.swStop ? Math.max(p.swStop.min ?? SWSTOP_MIN, T.stopPct) : T.stopPct) / 100), p.minStop || 0) // swstop-min12: a coin's tuned stop is never tighter than -12% on new trades
      : p.swStop ? Math.max(p.entry * (1 - p.swStop.pct / 100), p.minStop || 0) // swstop-v1: swing + 3 points, never past -18%
      : Math.max(p.entry * 0.9, sized, p.minStop || 0);
    if (T.stopPct && p.stopFloor >= price) p.stopFloor = Math.max(p.entry * (1 - cap / 100), supStop < price ? supStop : 0, p.minStop || 0);
    if (p.conf80 && p.stopFloor < p.entry) p.stopFloor = Math.max(p.entry * (1 - CONF80_STOP / 100), p.minStop || 0); // conf80-v1: -25% loss stop
    if (p.swStop) decide('swing_stop', {...p.swStop, stopFloor: p.stopFloor, tuned: !!T.stopPct});
    log('New exit plan: stop ' + mcOrPx(p.stopFloor) + ' (' + ((p.stopFloor / p.entry - 1) * 100).toFixed(1) + '%), a third at +' + (S.tune?.tp1 ?? 15) + '%, then a 12% trailing stop.' + (S.tune && (S.tune.stopPct || S.tune.tp1) ? ' (tuned for this coin)' : ''));
  }
  if (p.rules === 2 && !p.vp) setVolPlan(p, price);
  if (p.rules === 2) {
    if (p.bounce && price >= p.bounce.res * 1.03) { // broke through resistance: lift the stop under it, aim for the next line
      const old = p.bounce.res, nx = levelsAt(price).res;
      p.bounce.res = nx ? nx.v : old * 1.3; p.bounce.legs = (p.bounce.legs || 0) + 1; p.stopFloor = Math.max(p.stopFloor, old * 0.97);
      log('Broke through resistance. Stop moved up under it to ' + mcOrPx(p.stopFloor) + '.');
    }
    // runlock-v1 (owner Dec 6 4:31 PM CT, JOB review "2 looks good"): for a coin with cfg.lockAtSwing (JOB), the profit lock
    // and break-even move wait until the trade is up its normal hourly swing (fixed at the first check, max 20%), instead of
    // +4..8%: JOB's wins were sold at +3..5% while it swings ~13% an hour. Stops below the buy are unchanged.
    if (cfg.lockAtSwing && p.swingArm === undefined) { const sw = hourSwing()?.pct; p.swingArm = sw ? Math.round(Math.min(20, sw) * 10) / 10 : null; if (p.swingArm) log('Profit lock for this coin waits until +' + p.swingArm + '% (its normal hourly swing).'); }
    const arm = 1 + Math.max(p.vp?.arm ?? 8, p.swingArm || 0) / 100;
    if (p.peak >= p.entry * arm) p.stopFloor = Math.max(p.stopFloor, p.entry * BE_FLOOR);
    // Review fix 4 (Dec 3, from complete-trade data: 5 of 7 trades that reached +8% closed at break-even or worse).
    // From +8% the stop keeps HALF of the best gain (peak +8% -> stop +4%, +20% -> +10%), plus the 12% trail once that
    // is higher. This is a protective stop, so the $1/10% minimum for profit-taking sells doesn't apply to it.
    if (p.peak >= p.entry * arm) { const lock = p.entry * (1 + (p.peak / p.entry - 1) / 2); if (lock > p.stopFloor) { p.stopFloor = lock; p.locked = true; } p.stopFloor = Math.max(p.stopFloor, p.peak * 0.88); }
    if (p.half) p.stopFloor = Math.max(p.stopFloor, p.entry * BE_FLOOR, p.peak * 0.88);
    // Test fix (Dec 3, 2:10 PM CT): the label follows where the stop really is. A stop at the +1.5% floor is "break-even"
    // even after a partial sale (it used to say "locked in gain").
    if (price <= p.stopFloor) return [p.stopFloor >= p.entry ? (p.stopFloor > p.entry * (BE_FLOOR + 0.005) ? 'Trailing stop (locked in gain)' : 'Stop at the profit floor (' + BE_LBL + ')') : `Stop loss (${((price / p.entry - 1) * 100).toFixed(1)}% at sale, stop set at ${((p.stopFloor / p.entry - 1) * 100).toFixed(1)}%)`, true];
    const tp1 = S.tune?.tp1 ?? p.vp?.tp1 ?? 15;
    if (!p.half && !p.ltp && ch >= tp1 && bigEnough) return ['Took a third off at +' + tp1 + '%', false, 1 / 3]; // Job 1c: skipped while the limit take-profit is open
    return null;
  }
  // Only for trades the bot pyramided into (owner, Dec 3: "case by case", keep each bot's own selling rules): sell a
  // third at +50%, then the rest trails 20% under its high and never goes under break-even. Every other trade keeps
  // its bot's normal exits (bounce/resistance hold, runner, take profit, stops).
  if (p.adds && !cfg.partialTpPct) {
    if (!p.half && ch >= 50 && bigEnough) { return ['Took a third off at +50%', false, 1 / 3]; }
    if (p.half) { const trail = Math.max(p.entry * BE_FLOOR, p.peak * 0.8); if (price <= trail) return [price <= p.entry * (BE_FLOOR + 0.005) ? 'Runner stopped at break-even' : 'Runner trailing stop (locked in gain)']; }
  }
  if (p.bounce) return bounceExit(p, price, bigEnough);
  if (cfg.partialTpPct) { // sell part at a quick gain, then let the rest run with a stop that never goes under break-even
    if (!p.half && ch >= cfg.partialTpPct && bigEnough) return ['Took ' + Math.round((cfg.partialFrac ?? 0.5) * 100) + '% off at +' + cfg.partialTpPct + '%', false, cfg.partialFrac ?? 0.5];
    if (p.half) {
      const stop = Math.max(p.entry * BE_FLOOR, p.peak * (1 - (cfg.runTrailPct ?? 15) / 100));
      if (price <= stop) return [price <= p.entry * (BE_FLOOR + 0.005) ? 'Runner stopped at break-even' : 'Runner stop hit (locked in gain)'];
      if (cfg.takeProfitPct && ch >= cfg.takeProfitPct && bigEnough) return ['Take profit'];
      return null;
    }
    if (ch <= -(p.stopPct ?? cfg.stopLossPct)) return ['Stop loss', true];
    return null;
  }
  if ((p.tp ? price >= p.tp : ch >= cfg.takeProfitPct) && bigEnough) return [p.tpWhy || 'Take profit'];
  if (ch <= -(p.stopPct ?? cfg.stopLossPct)) return ['Stop loss', true];
  // rising stop: once up trailStartPct, the stop follows trailPct under the highest price since buying
  if (cfg.trailStartPct && (p.peak / p.entry - 1) * 100 >= cfg.trailStartPct && (1 - price / p.peak) * 100 >= cfg.trailPct) return ['Rising stop (locked in gain)'];
  if (cfg.maxHoldHours && (now() - p.at) / 3.6e6 >= cfg.maxHoldHours) return ['Held too long'];
  return null;
}

// Real on-chain cost of coins left behind by old bugs (Dec 3 review, from the buy transactions).
// USELESS: the 04:20 UTC buy paid 0.265543 SOL for 179.05 coins at SOL $71.35; 71.86 were never sold.
const ADOPT_COST = {
  'Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk': {qty: 179.05144, sol: 0.265543, solPrice: 71.35, why: 'real cost from the 04:20 UTC buy transaction'}
};

// ---------- Review A/B/G helpers (Dec 3) ----------
const RULES_VERSION = '2026-12-11e'; // 11e (Dec 11 5:47 PM CT, owner "Activate that now" + "Yes" to real money for the daily breakout strategy): dbo-live-v1, one bot per daily-breakout signal (Actions scan feed), buys once within 12 h of the close at <= close +10%, normal confidence sizing, stop at the signal's stop, break-even +1.5% once +15%, sells all at +30%. // 11d (Dec 11 5:10 PM CT, owner "Yes" to the confidence rescale): confrisk-v1, confidence -15 liquidity under $100K, -10 bought 25%+ under the 24h high, -10 market score under 40 (not while holding); buy bar unchanged. // 11c (Dec 11 4:26 PM CT, owner "Yes" to "skip buys when the trade plan expects a loss"): evgate-v1, no first buy when past trades of the same buy type averaged a loss after fees (5+ trades). // 11b (Dec 11 7:46 AM CT, owner "1 go" = base the market score on the moving coins): mkt-hot-v1, market reading (confidence points, down-market gate, market lessons) from Jupiter's hot lists ($1M+ memecoins), not all 246 screener coins. // 10n (Dec 10 10:18 PM CT, owner "No set it up now with your rules" + "Live trading"): pullback-v1, up day/12h/6h + down hour + dip holding (5-min higher low, buyers) counts as the 1h trend; down-hour limit skipped; confidence 78+ still needed. // 10m (Dec 10 9:53 PM CT, owner "just remove that limit"): noage-v1, no coin-age limit for buys or the screener (liquidity, holders, top-10, $1M, rug checks unchanged). // 10l (Dec 10 9:15 PM CT, owner "Move the confidence for Memes down to 78"): buys need confidence 78+ (was 80). // 10k (Dec 10 8:58 PM CT, owner "Ok move it to 40% for TWO"): TWO stop -40%, new buys only. // 10j reverted (owner "Change it to 37%"): TWO stays -37%. // 10i (Dec 10 8:20 PM CT, owner "Change the stop loss to 25% hard stop", "37 for two", "Yes"): stop25-v1 new trades' loss stop -25% (TWO -37%), open trades unchanged. // 10h (Dec 10 8:20 PM CT, owner "Just do it now and show it in the dashboard"): mkt-612-v1 market score = 40% day + 20% 12h + 20% 6h + 20% hour. // 10g (Dec 10 12:05 PM CT, owner "Change it. But if the confidence drops that overrules it right?"): conf80-v1, trades bought at 80+ (open too) loss stop -25%, sell sooner when confidence stays under 70 for 2 min while under the entry. // conflog-v1 (Dec 10 ~12 PM CT, record only): confidence history per bot every minute, 3 days, conf-data/. // 10f (Dec 10 11:46 AM CT, owner "even on the extra buys one dollar to sell minimum"): part1-v1, partial profit sales (third off, keep-half part, add trail) need $1+ net on the part sold. // 10e (Dec 10 11:39 AM CT, owner "just for today ... two active trades at a time and they can use the full balance"): max2-v1 until midnight CT, max 2 open trades, buys split free cash over the slots left. // 10d (Dec 10 11:37 AM CT, owner "OK, let's make that change"): min80-v1, every buy needs confidence 80+ (was 70). // 10c (Dec 10 5:29 AM CT, owner "Yes" to "at confidence 85+, use up to 75% of the free cash, with no fixed $50"): big85-v2, size score 85+ buys 75% of free cash (never less than normal, never blocks). // 10b (Dec 10 12:57 AM CT, owner "when confidence is 85 or more you can spend $50 on the first buy" + "Restart the bot with this"): big85-v1, size score 85+ buys $50 on the first buy (cash on hand limits it; not new coins; not staged). // 10a (Dec 10 12:08 AM CT, owner "We can't let that happen ... start a trailing stop loss so it has room to climb again"): minnet2-v1, profit-lock exits never sell under $1 net (even after a dip to break-even); only the loss stop or danger exits sell below. // 09m (Dec 9 11:22 PM CT, owner "increase it for Opcat right now restart"): OPCAT stop ceiling -22% (swing + 3, fits swings up to 19.5%). // 09l (Dec 9 11:05 PM CT, owner "I told you earlier to change it" + "Can you make the change in the current open trades?" + "Widen it"): stepadd5-v1 $10 add at every +5% while confidence within 5 points of the buy, each add trails 8% (open trades too); widen18-open, open trades' loss stops moved to -18%. // plan-v1 (Dec 9 ~11 PM CT, notes only): per-buy trade plan + score at close. // 09k (Dec 9 10:30 PM CT, owner "Move the 12% back to 18% we are cutting too soon"): swstop-min18, new trades' stop -18% (swing + 3 if bigger, NIO max -20%); open trades keep their stops. // 09j (Dec 9 7:14 PM CT, owner "OK, turn it on now"): hyb-v1, non-bounce buys rest at halfway to the 1-hour low for up to 60 min, then market only if above the signal. // 09i (Dec 9 6:04 PM CT, owner "don't sell unless we're gonna profit at least one dollar after all the fees"): minnet1-v1, gain-sales under $1 net are held; loss/danger/owner exits unchanged. // 09h (Dec 9 6:03 PM CT, owner "go back to the bigger stop you go ahead and make the changes"): swstop-min12, new trades' stop never tighter than -12% (swing + 3 if bigger, max -18%); open trades keep their stops. // 09g (Dec 9 5:32 PM CT, owner "yes to both" + "do like 5000"): floor3-v1 profit floor +3% (was +1.5%); updh-vol-v1 up-hour-and-day buys need $5K+ traded in the last hour; THIN_COINS per-coin notes (EMBER: $20K/hour, half size). // 09f (Dec 9 ~2:10 PM CT, owner "that rule needs to bypass the market"): updh-v1, coins up 1%+ on the hour and the day skip the market in confidence and may buy without the bounce rule (still 70+). // 09e 09e (Dec 9 ~1:45 PM CT, owner "get rid of the duplicate and check others"): coinmem-v1, one shared loss memory per coin; auto-adder skips hunt-list coins; duplicate idle bots removed. // 09d (Dec 9 9:11 AM CT, owner "take that perimeter away or lower it on the confidence scale"): chase-conf-v1, no-chasing is a 5-15 point confidence penalty instead of a block, none while 10%+ under the 6h high. // 09c 09c (Dec 9 8:34 AM CT, owner "Activate now / Real bot"): lessons-v2, each coin's last 3 losses decide market/day/hour conditions for its next buy. // 09b (Dec 9 7:47 AM CT, owner "500k mc" + "1" = all bots): mc500-v1, minimum market cap $500K for every buy type (dip rule still $250K-$1M). // 09a (Dec 9 4:43 AM CT, owner "Go with 1 and 2 now"): c5close-v1 new buys only right after a closed 5-min candle with the signal still on; lossbar-v1 next buy after a loss needs confidence above the losing buy's. // 08b (Dec 8 ~8:40 PM CT, owner "pause that coin for 6 hours"): losspause-v1, no buy of a coin for 6 h after any losing sale. // 08a (Dec 8 8:18 PM CT, owner "Set it up and turn it on"): trail4-v1, after +4% a break-even floor and a 7-20% swing-sized trail. // // 07b (Dec 7 6:33 AM CT, owner "put on live on real money right now"): keephalf-v1, once a trade has been up 10% it sells if it falls back to half of its best gain. // 07a (Dec 7 6:20 AM CT, owner "1. Yes"): size-35-20, confidence 75+ = 35% of account, 50-74 = 20%, else 10%. // 06a (Dec 6 10:15 AM CT, owner "No cap. change it now"): nocap-v1, no $ per-coin cap; buys (momentum too) = confidence % of the whole account (75+ 25%, 50-74 15%, else 10%). // 05g (Dec 5 10:45 PM CT, owner "Yes do it"): momkeep-v1, momentum floor keeps 40% of the peak gain once +15%. // 05f (Dec 5 9:20 AM CT, owner "25%"): minloss-size-v1 scaled, a loss-sale needs the trade down 25% of its cost, at least $1, at most $5 (still 15+ min old). 05e (Dec 5 9:19 AM CT, owner "Yes to all"): stepadd-v1 ($10 add at every +15% over the first buy, own 20% trail, no coin cap) and wkstop-v1 (new trades hold through stop-outs until the 7-day low or -30%, whichever is closer). 05d: 05d (Dec 5 8:34 AM CT, owner "Yes to all 3"): ltp-cosign-v1 (Jupiter limit sells co-signed after a strict check), lossfix-v1 (no re-buy after a loss until a lesson changed the coin's buy rules; momentum too), mkt-v2 (market = $1M+ memecoins, no stables/stocks/staked). 05c: lossfix built. 05b: chase-mkt-v1. // 05a (Dec 5 7:47 AM CT, owner "change to 15 minute"): minhold 30 -> 15 min (loss-sale still needs down $5). 04n (Dec 4 10:23 PM CT, owner): adds while confidence 70+, no rise or falling check. 04m (Dec 4 10:16 PM CT, owner "Yes do it"): addwin-v1, adds to winners skip the confidence-rise check (other add checks kept). 04l (Dec 4 ~6:15 PM CT, owner): soft rug warnings must hold 10 min while holding before a sale (rug10-v1).  LIVE Dec 4 ~6:10 PM CT (owner "Launch it now"): 04k only; 04j items (rugc-v1, mom-norebuy-v1) and minmc-v1 are built but OFF. 04k (Dec 4 ~6:10 PM CT, owner): no sale for a gain under $1 (minprofit-v1); no loss-sale in the first 30 min after a buy (minhold-v1); no loss-sale while the whole trade is down less than $5 (minloss-v1); crash/freeze/mint/suspicious/dev-selling exits stay instant. 04j (Dec 4 ~5:45 PM CT, owner): no momentum re-buy of a coin after a losing momentum sale that day (mom-norebuy-v1); while holding, a liquidity-drop rug sell needs the drop held 3 min (rugc-v1) unless price is 10%+ under its 10-min high. 04h (Dec 4, owner: "enact this now", "trailing stop loss", "dont put hard caps"): momentum mode mom-v2, breakout of the 1-hour high on 2x volume by a runner; stop 3% under the 15-min low (-4% to -18%); break-even at +10%, 20% trailing stop from +20%, no cap, no adds, up to $20. Real money only with MOM_FUNDED (owner exact yes); paper record always on. 04g (Dec 4 ~12:10 PM CT, owner: "Don't go past 18%"): new buys' initial stop = normal hourly swing + 3 points, never past -18% (swstop-v1); swing-fit gate blocks swing over 15.5%. 04f (Dec 4, Job 1c, owner-approved line): $10 Jupiter limit take-profit at +15% after each live buy of $10+ (ltp-v1); third-off at tp1 skipped while it is open; stops cancel it first. Only when JUP_API_KEY is set. 04e (Dec 4 8:57 AM CT, owner-approved): $20 per-coin cap also on the first buy. 04d: 04d (Dec 4 8:24 AM CT, owner-approved): daily buy limit counts only losing buys (buylim-v1). 04c: 04c (Dec 4 ~8:30 AM CT, owner-approved): no 6-hour low = skip funded buy; size from min(score, scoreOld). 04b: // 04b: volume-climax +5 now needs net buying (vc-dir-v1). 04a: // Dec 4 7:10 AM CT: late-buy block (25%+ over 6-h low), demand + volume-climax weights // bump when buy/exit rules change, so results can be compared by version
// Ownership fencing (MB-50 follow-up): the server says whether THIS copy (its generation) still owns this coin. Buys fail
// closed (no answer = no buy). Sells fail OPEN on a missing answer (a protective sell must not wait on the server), but
// stop when the server clearly says another bot or a newer copy owns the coin.
const fenceProblem = kind => fenceProblemX(kind, {url: process.env.FENCE_URL, id: process.env.FENCE_ID, gen: process.env.FENCE_GEN, mint: MINT});
// Only the server copy holding the trading lock may send (the server renews a lease file every 10 s).
// Only the copy holding a freshly confirmed lock may sign and send. Anything else: nothing is sent.
function leaseProblem(kind) {
  const f = process.env.LEASE_FILE; if (!f) return null;
  try {
    const l = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (l.lost || l.token !== process.env.OWNER_TOKEN) return 'another server copy holds the trading lock';
    if (l.until - now() >= 8e3) return null;
    // Review (Dec 3): ChatGPT and the coordinator: no sending at all once ownership can't be verified (a stale copy's
    // duplicate sell isn't guaranteed to fail harmlessly). Monitoring and alerts keep running.
    return 'trading lock could not be confirmed (memory store unreachable)';
  } catch (e) { return 'trading lock unreadable'; }
}
// Decision history (review C): buys, skips (when the reason changes), exits, blind spots. Never truncated.
let decDir = null;
function decide(type, d = {}) {
  const root = process.env.STATE_ROOT; if (!root) return;
  try {
    // Dec 4 (record-loss fix): the old single file was read, parsed and rewritten whole on EVERY call (cost grew with
    // history, size unmeasured). Now one file per bot per UTC day, kept valid JSON by appending in place ("…]" -> ",{…}]"),
    // so a write costs only its own record. Cap 2 MB per bot per day (drops counted, never silent). The old file is kept.
    const t0 = process.hrtime.bigint(), st = S.decStats ||= {v: 'dec-v2', writes: 0, bytes: 0, dropped: 0, maxUs: 0, sumUs: 0};
    if (!decDir) { fs.mkdirSync(root + '/decisions', {recursive: true}); decDir = root + '/decisions/' + STATE_FILE.split('/').slice(-2).join('-').replace(/\.json$/, ''); }
    const day = new Date(now()).toISOString().slice(0, 10), f = decDir + '-' + day + '.json';
    const rec = JSON.stringify({at: now(), type, coin: cfg.coinName, rules: RULES_VERSION, ...d});
    let size = 0; try { size = fs.statSync(f).size; } catch (e) {}
    if (size + rec.length > 2e6) { st.dropped++; st.droppedAt = now(); return; }
    if (size < 2) fs.writeFileSync(f, '[' + rec + ']');
    else { const fd = fs.openSync(f, 'r+'); try { fs.writeSync(fd, ',' + rec + ']', size - 1); } finally { fs.closeSync(fd); } }
    const us = Number(process.hrtime.bigint() - t0) / 1000; st.writes++; st.bytes += rec.length + 1; st.sumUs += us; st.maxUs = Math.max(st.maxUs, Math.round(us)); st.file = f.split('/').pop(); st.fileBytes = size + rec.length + 1;
  } catch (e) {}
}
// Complete-position tracking (review G): capital in (first buy + adds), money out (partials + final), best and worst
// point of the whole position, so a closed trade shows how much of its best moment it kept.
function initPosTrack(p) {
  if (p.capIn != null) return;
  const parts = (S.closed || []).filter(t => t.at >= p.at);
  p.capIn = p.cost + parts.reduce((a, t) => a + (t.cost || 0), 0);
  p.outSoFar = parts.reduce((a, t) => a + (t.out || 0), 0);
  p.parts = parts.map(t => ({at: t.at, out: t.out, cost: t.cost, why: t.why, sig: t.sig}));
  p.adds = p.adds || 0; p.addLog = p.addLog || [];
}
function trackPos(p, price) {
  initPosTrack(p);
  const prof = p.qty * price + p.outSoFar - p.capIn;
  if (p.maxProfit == null || prof > p.maxProfit) { p.maxProfit = prof; p.maxProfitAt = now(); }
  // keepsh-v1 PAPER SHADOW (owner Dec 7 6:15 AM CT "Paper trade it can we get more though?"): once the trade has been up
  // 10% (momentum) or 15% (others), what if it sold when price fell back to keep 50% / 60% / 75% of its best gain?
  // Records the first time each line is crossed. Never sells; the real exit rules are unchanged.
  if (p.entry > 0 && price > 0) {
    p.ksPeak = Math.max(p.ksPeak || p.entry, price);
    const pk = (p.ksPeak / p.entry - 1) * 100, g = (price / p.entry - 1) * 100, sh = p.keepSh ||= {};
    if (pk >= (p.mom || p.thesis?.mom ? 10 : 15)) for (const k of [50, 60, 75]) if (!sh[k] && g <= pk * k / 100)
      sh[k] = {at: now(), peakPct: +pk.toFixed(1), pct: +g.toFixed(1), usd: +(prof - 0.0135 * p.qty * price).toFixed(2)};
    // keepsh-v2 (owner Dec 7 6:17 AM CT "add a few more options"): 10% trail from the peak once +15%; and half sold at +15%.
    const hit = () => ({at: now(), peakPct: +pk.toFixed(1), pct: +g.toFixed(1), usd: +(prof - 0.0135 * p.qty * price).toFixed(2)});
    if (pk >= 15 && !sh.trail10 && price <= p.ksPeak * 0.9) sh.trail10 = hit();
    if (!sh.half15 && g >= 15) sh.half15 = hit();
    if (pk >= 10 && !sh.keep50at10 && g <= pk * 0.5) sh.keep50at10 = hit(); // owner Dec 7 "Is 15% too much": same keep-half, starting at +10% for every trade
  }
  if (p.minProfit == null || prof < p.minProfit) p.minProfit = prof;
}
function positionRecord(p, finalOut, why, sig) {
  initPosTrack(p);
  const totalOut = p.outSoFar + finalOut, pnl = p.costUnknown ? null : totalOut - p.capIn;
  const r = {coin: cfg.coinName, openedAt: p.at, closedAt: now(), held: now() - p.at, capIn: p.capIn, firstBuy: p.baseCost || (p.capIn - (p.addLog || []).reduce((a, x) => a + x.cost, 0)),
    adds: p.addLog || [], partials: p.parts || [], finalOut, totalOut, pnl, costUnknown: !!p.costUnknown,
    maxProfit: p.maxProfit ?? null, minProfit: p.minProfit ?? null, mfePct: p.maxProfit != null ? p.maxProfit / p.capIn * 100 : null, maePct: p.minProfit != null ? p.minProfit / p.capIn * 100 : null,
    captured: pnl != null && p.maxProfit > 0 ? pnl / p.maxProfit : null, givenBack: pnl != null && p.maxProfit != null ? Math.max(0, p.maxProfit - pnl) : null,
    entry: p.entry, high: p.peak, low: p.low, why, sig, ctx: p.ctx || null, timing: S.lastSwapTiming || null, rules: p.rulesVersion || null, adopted: !!p.adopted,
    thesis: p.thesis || null, plan: (() => { try { return scorePlan(p, pnl); } catch (e) { return null; } })(), shadow: p.shadow || null,
    keepShadow: p.keepSh ? {...Object.fromEntries([50, 60, 75, 'trail10', 'keep50at10'].map(k => [k, p.keepSh[k] ? p.keepSh[k].usd : (pnl != null ? +pnl.toFixed(2) : null)])),
      half15: p.keepSh.half15 && pnl != null ? +(0.5 * p.keepSh.half15.usd + 0.5 * pnl).toFixed(2) : (pnl != null ? +pnl.toFixed(2) : null)} : null, keepShadowHit: p.keepSh || null, fees: p.feesAll || null};
  // Confidence v2 shadow (display only): where v2 first said REDUCE? or SELL?, vs where the bot really sold.
  { const s1 = (p.shadow || []).find(x => x.status === 'SELL?' || x.status === 'REDUCE?'), exitPx = p.qty > 0 ? null : null;
    if (s1) r.v2First = {at: s1.at, status: s1.status, price: s1.price, vsExitPct: S.price ? Math.round((s1.price / S.price - 1) * 1000) / 10 : null, minutesEarlier: Math.round((now() - s1.at) / 60e3)}; }
  (S.positions ||= []).unshift(r);
  for (const t of S.tuneLog || []) if (!t.outcome && t.at < p.at) t.outcome = {pnl: r.pnl, closedAt: r.closedAt, why, kept: r.captured};
  if (r.plan?.result) log('TRADE PLAN RESULT (' + PLAN_V + '): ' + r.plan.result.text);
  decide('position_closed', r);
  return r;
}
// ---------- Job 1c (owner, Dec 4): $10 Jupiter limit take-profit, live only ----------
// After each live buy of $10 or more: a Jupiter limit sell of $10.30 worth of the coins (the whole position if that is
// smaller) at entry +15%. The rest keeps the normal exit plan; the third-off at +tp1 is skipped while the order is open
// (the order IS the first take-profit). Before any full exit the order is cancelled (coins back to the wallet), then the
// usual market sell runs. If the cancel can't get through, the coins in the wallet are sold now and the cancel is
// retried every 30 s; the rest is sold as soon as it is back. Fills are booked from Jupiter's order record.
let ltpBusy = null;
const LTP_WHY = 'Limit take-profit filled at +15%';
const ltpLeft = L => BigInt(L.raw) - BigInt(L.usedRaw || '0');
// ltp-probe (Dec 5): once a day per bot, while holding $10+, ask Jupiter to build (not sign) a limit-order deposit and record
// what it does, so the 3-signer question can be answered from facts. Never signs, never sends.
async function ltpProbe(p, info) {
  if (!live?.ltp?.craftOnly || !live.ltpDescribe || !p || !(p.qty * (S.price || p.entry) >= 11)) return;
  if (now() - (S.ltpProbeAt2 || 0) < 24 * 3.6e6) return;
  S.ltpProbeAt2 = now(); save();
  try {
    const dec = info?.decimals ?? cfg.decimals; if (dec == null) return;
    const raw = BigInt(Math.floor(p.qty * 0.9 * 10 ** dec));
    const r = await live.ltp.craftOnly({mint: MINT, raw});
    if (!r.tx) { log('Jupiter probe: no transaction returned (' + r.keys.join(',') + ')'); return; }
    const d = live.ltpDescribe(r.tx);
    decide('ltp_probe', {...d, vault: r.vault, raw: raw.toString()});
    log('Jupiter probe (nothing signed): ' + d.nSig + ' signers [' + d.signers.map((x, i) => x.slice(0, 8) + (x === d.wallet ? '=bot' : '') + (d.presigned[i] ? ' pre-signed' : ' blank')).join(', ') + '], vault ' + JSON.stringify(r.vault).slice(0, 200));
    for (const [i, ix] of d.ix.entries()) log('Jupiter probe ix' + i + ': ' + ix.prog + ' accounts ' + ix.acc.join(',') + ' data ' + ix.data);
  } catch (e) { log('Jupiter probe failed: ' + e.message + ' (tries again in 10 min)'); S.ltpProbeAt2 = now() - 24 * 3.6e6 + 10 * 60e3; save(); }
}
async function ltpPlace(p, info) {
  if (!live?.ltp || p.ltp || p.ltpTried || S.pos !== p) return;
  p.ltpTried = true;
  let bal = null; try { bal = await live.tokBal(true); } catch (e) {}
  const dec = bal?.dec ?? info?.decimals ?? cfg.decimals;
  if (dec == null) { log('Limit take-profit not placed (coin decimals unknown): normal exit plan.'); return; }
  let qtyRaw = BigInt(Math.floor(p.qty * 10 ** dec)); if (bal?.raw > 0n && bal.raw < qtyRaw) qtyRaw = bal.raw;
  const plan = ltpPlan({cost: p.cost, entry: p.entry, qtyRaw, dec, });
  if (!plan) { decide('ltp_skip', {cost: p.cost, why: 'buy under $10'}); return; }
  p.ltp = {v: LTP_VERSION, tpPct: 15, state: 'placing', raw: plan.raw.toString(), dec, trigger: plan.trigger, whole: plan.whole, usdAtEntry: plan.usdAtEntry, at: now(), usedRaw: '0', outRaw: '0'};
  save();
  try {
    const r = await live.ltp.place({mint: MINT, raw: plan.raw, triggerUsd: plan.trigger});
    Object.assign(p.ltp, {id: r.id, sig: r.sig, state: 'open'});
    log('Limit take-profit placed on Jupiter: ' + (plan.whole ? 'the whole position' : usd(plan.usdAtEntry) + ' of ' + usd(p.cost)) + ' sells at ' + plan.trigger.toPrecision(4) + ' (+15%). The rest keeps the normal exit plan.');
    decide('ltp_placed', {id: r.id, sig: r.sig, raw: p.ltp.raw, trigger: plan.trigger, whole: plan.whole, usd: plan.usdAtEntry, v: LTP_VERSION});
  } catch (e) {
    const msg = String(e.message).slice(0, 160);
    if (e.sent) { p.ltp.state = 'unknown'; p.ltp.err = msg; log('Limit take-profit: Jupiter answered with an error after the order was sent (' + msg + '). Checking whether it exists before anything else.'); }
    else { p.ltpFail = msg; p.ltp = null; log('Limit take-profit not placed (' + msg + '): the normal exit plan (third off at +tp1, trailing) applies.'); }
    decide('ltp_failed', {err: msg, sent: !!e.sent, v: LTP_VERSION});
  }
  save();
}
// Book whatever the order sold since the last look. Returns true if that closed the whole position.
function ltpBook(p, L, r, px, sig) {
  const du = r.usedRaw - BigInt(L.usedRaw || '0'), dout = r.outRaw - BigInt(L.outRaw || '0');
  if (du <= 0n) return false;
  L.usedRaw = r.usedRaw.toString(); L.outRaw = r.outRaw.toString();
  const soldQty = Number(du) / 10 ** L.dec, out = Number(dout) / 1e9 * (px.sol || 0);
  const full = L.whole && r.filled || soldQty >= p.qty * 0.999;
  decide('ltp_fill', {id: L.id, soldQty, out, full, state: r.state, v: LTP_VERSION});
  const closed = bookSale(p, out, soldQty, 'Limit take-profit filled at +' + (L.tpPct ?? 15) + '%' + (r.filled ? '' : ' (part filled)'), sig || null, px, full) === true;
  return closed;
}
// Wait (up to ~15 s) until the cancelled order's coins show in the wallet again.
async function ltpWaitBack(before, want) {
  for (let i = 0; i < 8; i++) {
    await new Promise(res => setTimeout(res, i ? 2000 : 1500));
    let t = null; try { t = await live.tokBal(true); } catch (e) {}
    if (t && t.raw >= before + want * 999n / 1000n) return true;
  }
  return false;
}
// After an unclear placement (error after sending, or a restart mid-way): does the order exist? 'open' | 'none' | 'unknown'
async function ltpResolve(p) {
  const L = p.ltp; let o = null;
  try { o = L.id ? await live.ltp.find(MINT, L.id) : (await live.ltp.active(MINT)).find(x => String(x.initialInputAmount) === L.raw) || null; } catch (e) { return 'unknown'; }
  if (o) { L.id = o.id; L.state = ltpRead(o).state || 'open'; log('Limit take-profit found on Jupiter (' + L.state + '): kept.'); save(); return 'open'; }
  let t = null; try { t = await live.tokBal(true); } catch (e) { return 'unknown'; }
  if (t && t.raw >= BigInt(Math.floor(p.qty * 10 ** L.dec * 0.99))) { log('Limit take-profit: no order on Jupiter and all the coins are in the wallet, so it was never placed. Normal exit plan.'); p.ltpFail = 'not placed'; p.ltp = null; save(); return 'none'; }
  return 'unknown';
}
// Cancel the order and get the coins back. 'closed' = a fill closed the position, 'back' = order gone and coins in the
// wallet (or nothing was left in it), 'stuck' = the cancel didn't go through.
async function ltpRelease(p, px, tries = 3) {
  const L = p.ltp; if (!L) return 'back';
  if (!L.id || L.state === 'unknown') { const k = await ltpResolve(p); if (k === 'none') return 'back'; if (k === 'unknown') return 'stuck'; }
  let o = null; try { o = await live.ltp.find(MINT, L.id); } catch (e) {}
  if (o) { const r = ltpRead(o); if (ltpBook(p, L, r, px)) return 'closed'; if (r.filled || r.left === 0n) { p.ltpDone = {...L, state: r.state}; p.ltp = null; return 'back'; } }
  const left = ltpLeft(L);
  let before = 0n; try { before = (await live.tokBal(true)).raw; } catch (e) {}
  for (let i = 0; i < tries; i++) {
    try {
      const c = await live.ltp.cancel(L.id);
      log('Limit take-profit cancelled (' + (c.sig ? c.sig.slice(0, 8) + '…' : 'no signature') + '): coins going back to the wallet.');
      decide('ltp_cancel', {id: L.id, sig: c.sig, v: LTP_VERSION});
      const back = await ltpWaitBack(before, left);
      // a fill can race the cancel: read the order once more and book anything it sold
      try { const o2 = await live.ltp.find(MINT, L.id); if (o2 && ltpBook(p, L, ltpRead(o2), px)) return 'closed'; } catch (e) {}
      if (!back) log('Limit take-profit: coins not visible in the wallet yet after the cancel; the sell reads the real balance.');
      p.ltpDone = {...L, state: 'cancelled', cancelSig: c.sig}; p.ltp = null; save();
      return 'back';
    } catch (e) {
      L.err = String(e.message).slice(0, 160);
      try { const o2 = await live.ltp.find(MINT, L.id); if (o2) { const r = ltpRead(o2); if (ltpBook(p, L, r, px)) return 'closed'; if (r.filled || (!r.open && r.left === 0n)) { p.ltpDone = {...L, state: r.state}; p.ltp = null; return 'back'; } } } catch (e2) {}
      if (i + 1 < tries) await new Promise(res => setTimeout(res, 1000));
    }
  }
  decide('ltp_cancel_failed', {id: L.id, err: L.err, v: LTP_VERSION});
  return 'stuck';
}
// Every 45 s while an order is open (30 s while a cancel is owed): book fills, clean up expired orders, retry a cancel.
async function ltpTick(p, px) {
  const L = p.ltp; if (!L || !live?.ltp || ltpBusy) return;
  if (L.state === 'placing') L.state = 'unknown'; // a restart during placement
  if (now() - (L.checkAt || 0) < (L.stuck ? 30e3 : 45e3)) return;
  L.checkAt = now();
  if (L.state === 'unknown' && !L.stuck) { if (await ltpResolve(p) === 'unknown' && now() - L.at > 10 * 60e3 && !L.alerted) { L.alerted = true; S.alert = cfg.coinName + ': could not confirm whether the Jupiter limit take-profit exists (' + (L.err || '?') + '). Still checking.'; log('ALERT: ' + S.alert); } return; }
  if (L.stuck) {
    const g = await ltpRelease(p, px, 1);
    if (g === 'stuck') { if (L.stuck) S.waiting = 'Sell owed (' + (p.forceExit || 'exit') + '): the coins in the Jupiter limit order could not be cancelled yet. Retrying every 30 s'; return; }
    if (g === 'back' && L.stuck) log('Limit take-profit cancelled on retry: selling the rest now (' + p.forceExit + ').');
    return;
  }
  let o = null; try { o = await live.ltp.find(MINT, L.id); } catch (e) { L.err = String(e.message).slice(0, 160); return; }
  if (!o) return;
  const r = ltpRead(o); L.state = r.state;
  if (ltpBook(p, L, r, px)) return;
  if (r.filled || (!r.open && r.left === 0n)) { log('Limit take-profit done: ' + usd(Number(BigInt(L.outRaw)) / 1e9 * (px.sol || 0)) + ' received. The rest rides the normal exit plan.'); p.ltpDone = {...L}; p.ltp = null; save(); return; }
  if (r.needsWithdraw) { log('Limit take-profit ended without filling (' + r.state + '): getting the coins back.'); await ltpRelease(p, px, 1); }
}
// Book a sale from its transaction: partial or full (review B: the real amount sold, not the planned fraction).
function bookSale(p, out, soldQty, why, sig, px, full, feeUsd) {
  initPosTrack(p);
  const frac = full || !(soldQty > 0) ? 1 : Math.min(1, soldQty / p.qty);
  // fees-v1 (owner Dec 7 "show the fees on the trades", display only): what this sale lost to the swap (under the
  // trigger price) and the network fee. Rent is never part of a sale here (the coin account stays open).
  const sq = frac >= 0.999 ? p.qty : soldQty, sellFee = feeUsd > 0 ? feeUsd : 0, sellUnder = sq > 0 && px.coin ? sq * px.coin - out - sellFee : null;
  p.feeSell = {under: (p.feeSell?.under || 0) + (sellUnder || 0), fee: (p.feeSell?.fee || 0) + sellFee};
  const buyFees = () => ({buyOver: p.seen && p.qtyBuy ? p.capIn0 - p.qtyBuy * p.seen - (p.buyFeeUsd || 0) : null, buyFee: p.buyFeeUsd ?? null, rent: p.rentUsd ?? null});
  if (frac < 0.999) {
    const part = p.cost * frac, pnl = p.costUnknown ? null : out - part;
    S.closed.unshift({cost: part, out, pnl, why, at: now(), held: now() - p.at, entry: p.entry, exit: px.coin, high: p.peak, sig, partial: true, mom: !!p.mom, costUnknown: !!p.costUnknown, timing: S.lastSwapTiming || null, fees: {sellUnder, sellFee}});
    if (pnl != null) { S.day.pnl += pnl; S.totalPnl += pnl; }
    const isAdd = /^Add trail/.test(why);
    p.cost -= part; p.qty -= soldQty; if (!isAdd) p.half = true; p.outSoFar += out; p.parts.push({at: now(), out, cost: part, qty: soldQty, why, sig});
    if (isAdd && p.tranches?.length) { const i = p.tranches.findIndex(t => Math.abs(t.qty - soldQty) / t.qty < 0.05) ; p.tranches.splice(i >= 0 ? i : 0, 1); }
    S.exitPending = null; S.alert = null;
    log('SOLD part of ' + cfg.coinName + ' (' + why + '): ' + (pnl == null ? usd(out) + ' (cost unknown)' : sgn(pnl)) + '. The rest rides with the stop at break-even or better.');
    decide('sell_part', {why, out, cost: part, sig});
    S.waiting = 'Holding the runner'; return false;
  }
  const pnl = p.costUnknown ? null : out - p.cost;
  S.closed.unshift({cost: p.cost, out, pnl, why, at: now(), held: now() - p.at, entry: p.entry, exit: px.coin, high: p.peak, sig, mom: !!p.mom, costUnknown: !!p.costUnknown, timing: S.lastSwapTiming || null,
    fill: p.qty > 0 ? out / p.qty : null, slipVsTriggerPct: p.qty > 0 && px.coin ? ((out / p.qty) / px.coin - 1) * 100 : null, fees: {...buyFees(), sellUnder, sellFee}});
  p.feesAll = {...buyFees(), sellUnder: p.feeSell.under, sellFee: p.feeSell.fee};
  if (pnl != null) { S.day.pnl += pnl; S.totalPnl += pnl; if (pnl < 0) S.lastLossAt = now(); }
  if (/Stop|Crash|Freeze/.test(why)) { S.needRecover = true; S.lastStopPrice = px.coin; }
  { const whole = p.costUnknown ? null : (p.outSoFar || 0) + out - (p.capIn ?? p.cost); // whole position incl. earlier partial sales
    { const xs = (S.xsOpen || []).find(x => x.id === p.xsId); if (xs) { xs.fundedDone = true; xs.fundedPnl = whole; xs.fundedWhy = why; } }
    if (countsAsLosingBuy(whole)) { S.day.lossBuys = (S.day.lossBuys || 0) + 1; decide('loss_buy_count', {n: S.day.lossBuys, pnl: whole, v: BUYLIM_VERSION}); }
    S.lastWinExit = whole != null && whole > 0 ? {mint: MINT, price: px.coin, at: now(), why, conf: S.confidence ?? null, floor: p.stopFloor ?? null, pnl: whole} : null; }
  S.lastExitRug = /^Rug/.test(why); if (S.lastExitRug) S.rugBlockedAt = now();
  if (S.lastExitRug) { // remember it: the next buy of this coin has to pass a re-check (owner, Dec 3)
    const recent = (S.rugExits || []).filter(t => t >= now() - 2 * 3.6e6); recent.push(now()); S.rugExits = recent;
    const liqs = rugAt(60).map(r => r[1]).filter(Number.isFinite);
    S.rugExit = {at: now(), price: px.coin, liq: info?.liq ?? null, liqBefore: liqs.length ? Math.max(...liqs) : null, count: recent.length, why};
  } else if (pnl > 0) { S.rugExit = null; S.rugExits = []; }
  if (pnl != null && pnl < 0) startReview(S.closed[0], p, why);
  else if (pnl != null && pnl > 0) startWinReview(S.closed[0], p, why);
  if (pnl != null) cmSync(true); // coinmem-v1: tell the coin's other bots
  const rec = positionRecord(p, out, why, sig);
  S.pos = null; S.lastExitAt = now(); S.sellShrink = 0; S.exitPending = null; S.alert = null;
  log('SOLD ' + cfg.coinName + ' (' + why + '): ' + (pnl == null ? usd(out) + ' (cost unknown)' : sgn(pnl)) + (rec.pnl != null && rec.partials.length ? '. Whole trade: ' + sgn(rec.pnl) : ''));
  return true;
}
// A transaction whose outcome we don't know yet: find out by signature before doing anything else (review A3).
async function settlePending(px) {
  const pt = S.pendingTx;
  let r; try { r = await live.resolveTx(pt); } catch (e) { S.waiting = 'Checking whether the last ' + (pt.kind || 'trade') + ' went through (Solana busy). Nothing else is sent until then'; return false; }
  if (r.state === 'unknown') {
    S.waiting = 'Waiting to learn whether the last ' + (pt.kind || 'trade') + ' went through (' + r.why + '). Nothing else is sent until then';
    if (now() - pt.sentAt > 10 * 60e3 && !pt.alerted) { pt.alerted = true; S.alert = 'Outcome of transaction ' + pt.sig.slice(0, 8) + '… still unknown after 10 min. Nothing else is sent for ' + cfg.coinName + ' until it is known.'; log('ALERT: ' + S.alert); }
    return false;
  }
  S.pendingTx = null; if (pt.alerted) S.alert = null;
  if (pt.kind === 'buy' || pt.kind === 'add') releaseCash(r.state === 'landed' ? 60e3 : 0); // outcome known: free the reserved cash
  if (r.state === 'expired') { log('The ' + pt.kind + ' sent at ' + new Date(pt.sentAt).toISOString().slice(11, 19) + ' UTC never landed (expired, no fee).'); decide('tx_expired', pt); return true; }
  if (r.state === 'failed') {
    log('The ' + pt.kind + ' ' + pt.sig.slice(0, 8) + '… failed on chain (network fee paid, nothing else moved).'); decide('tx_failed', pt);
    if (pt.kind === 'sell') { S.day.sellFails = (S.day.sellFails || 0) + 1; S.day.failFeeUsd = (S.day.failFeeUsd || 0) + 0.000305 * (px.sol || 0); }
    return true;
  }
  const a = r.amounts, cost = -a.sol * px.sol;
  if ((pt.kind === 'buy' || pt.kind === 'add') && a.tok > 0) {
    if (S.pos && pt.kind === 'add') { const p = S.pos; initPosTrack(p); p.cost += cost; p.qty += a.tok; p.entry = p.cost / p.qty; p.capIn += cost; p.addLog.push({at: pt.sentAt, cost, sig: pt.sig}); }
    else if (!S.pos) S.pos = {noMinLoss: MINLOSS_NEW_OFF || undefined, cost, qty: a.tok, entry: cost / a.tok, peak: cost / a.tok, low: cost / a.tok, last: px.coin, at: pt.sentAt, sig: pt.sig, capIn: cost, outSoFar: 0, parts: [], addLog: [], rulesVersion: RULES_VERSION, lateBooked: true};
    log('The ' + pt.kind + ' ' + pt.sig.slice(0, 8) + '… did go through: recorded from its transaction (' + usd(cost) + ' for ' + a.tok + ' ' + cfg.coinName + ').');
    decide('tx_landed_late', {...pt, cost, qty: a.tok});
  } else if (pt.kind === 'sell' && S.pos && a.sol > 0) {
    bookSale(S.pos, a.sol * px.sol, -a.tok, (pt.why || 'Sell') + ' (confirmed late)', pt.sig, px);
  }
  return true;
}

// ---------- main loop ----------
let info = S.info || null, infoAt = 0;
// conflog-v1 (owner Dec 10 11:53 AM CT "confidence ... is the heartbeat of our bot, it needs to be tracked every which way"):
// once a minute every running bot saves its confidence with the price, its parts (the why text, stored once per change),
// hour/day change, market breadth and whether a trade is open, to conf-data/<bot>.json (3 days kept). Record only.
const CONFLOG_ON = process.env.CONFLOG !== 'off' && !!process.env.STATE_ROOT, CONFLOG_KEEP_MIN = 3 * 1440;
let CL = null, clSavedAt = 0, clAt = 0;
function confRecord(price, info) {
  if (!CONFLOG_ON || now() - clAt < 60e3 || !(price > 0)) return; clAt = now();
  const dir = process.env.STATE_ROOT + '/conf-data', file = dir + '/' + CM_SRC.replace('/', '_');
  if (!CL) { try { CL = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { CL = null; } if (!CL || CL.v !== 'conflog-v1') CL = {v: 'conflog-v1', cols: ['minute (unix/60)', 'price', 'confidence', 'confidence before demand points', 'trade open 1/0', '1h %', '24h %', 'market % up', 'why index'], rows: [], why: []}; }
  CL.coin = cfg.coinName; CL.mint = cfg.contract;
  const C = confidence(price, info); let w = CL.why.indexOf(C.why); if (w < 0) { CL.why.push(C.why); w = CL.why.length - 1; }
  const r1 = x => x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10;
  CL.rows.push([Math.floor(now() / 60e3), +price.toPrecision(6), C.score, C.scoreOld, S.pos ? 1 : 0, r1(info?.ch1h), r1(info?.ch24h), S.market && !S.market.unknown ? Math.round(S.market.up1h * 100) : null, w]);
  const cut = Math.floor(now() / 60e3) - CONFLOG_KEEP_MIN; if (CL.rows[0][0] < cut) { CL.rows = CL.rows.filter(r => r[0] >= cut); const used = [...new Set(CL.rows.map(r => r[8]))].sort((a, b) => a - b), map = new Map(used.map((o, i) => [o, i])); CL.why = used.map(o => CL.why[o]); for (const r of CL.rows) r[8] = map.get(r[8]); }
  if (now() - clSavedAt >= 5 * 60e3) { clSavedAt = now(); try { fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(file + '.tmp', JSON.stringify(CL)); fs.renameSync(file + '.tmp', file); } catch (e) {} }
}
async function step() {
  if (dayKey(now()) !== S.day.key) S.day = {key: dayKey(now()), pnl: 0, buys: 0, lossBuys: 0};
  if (S.day.lossBuys == null) { // first run on 04d mid-day: count today's already-closed losing positions (partial sales grouped by entry)
    const g = {}; for (const c of S.closed || []) { if (dayKey(c.at) !== S.day.key) continue; const k = String(c.entry); g[k] ||= {pnl: 0, unk: false, full: false};
      if (c.pnl == null) g[k].unk = true; else g[k].pnl += c.pnl; if (!c.partial) g[k].full = true; }
    S.day.lossBuys = Object.values(g).filter(x => x.full && countsAsLosingBuy(x.unk ? null : x.pnl)).length; }
  const infoEvery = cfg.rugGuard ? (S.pos ? 15e3 : 60e3) : 5 * 60e3;
  if (now() - infoAt >= infoEvery) { try { info = await market.info(); infoAt = now(); S.info = info; noteRug(info); } catch (e) { log('Couldn\'t refresh coin info: ' + e.message); if (cfg.rugGuard && S.pos && now() - infoAt > 2 * 60e3) log('Rug check: no fresh coin data for 2 min while holding'); } }
  const px = await market.prices();
  if (!px.coin || !px.sol) { if (!S.blindSince) { S.blindSince = now(); if (S.pos) decide('blind_start', {holding: true}); } S.blindCount = (S.blindCount || 0) + 1; throw new Error('No price from Jupiter' + (S.pos ? ' (stop and targets cannot be checked until a price comes back)' : '')); }
  S.priceAt = px.at; // review C: when this price was read
  if (S.blindSince) { const sec = Math.round((now() - S.blindSince) / 1000); if (sec >= 30) { log('Price is back after ' + sec + ' s without one' + (S.pos ? ' (exits could not be checked during that time)' : '') + '.'); decide('blind_end', {sec, holding: !!S.pos}); } S.blindSince = 0; }
  if (live && S.pendingTx && !(await settlePending(px))) return;
  const prev = S.hist.length ? S.hist[S.hist.length - 1][1] : null;
  S.hist.push([now(), px.coin]);
  updateReviews(px.coin);
  S.hist = S.hist.filter(([t]) => t >= now() - 4 * 3.6e6); // 4 h: the anti-chasing check uses the 4-hour average (the tested value)
  noteHigh(px.coin);
  await refreshLevels();
  if (S.levels) { const l = levelsAt(px.coin); S.levels.support = l.sup?.v ?? null; S.levels.resistance = l.res?.v ?? null; S.levels.next = l.next?.v ?? null; S.levels.supSrc = l.sup?.src; S.levels.resSrc = l.res?.src; }
  S.price = px.coin; S.solPrice = px.sol; S.mcap = mcapOf(px.coin, info);
  try { S.tfConf = tfConfidence(px.coin, info); } catch (e) { S.tfConf = null; }
  try { confRecord(px.coin, info); } catch (e) {}
  try { S.c2 = confV2(px.coin, info); } catch (e) { S.c2 = {v: 2, error: String(e.message).slice(0, 80), at: now()}; }
  try { if (S.pos && !S.pos.xsId && !S.pos.unresolved) xsInit(S.pos); xsTick(px.coin, prev); } catch (e) { S.xsErr = String(e.message).slice(0, 80); }
  try { if (S.pos && !S.pos.cmpId && !S.pos.unresolved && now() - (S.pos.at || 0) < 2 * 60e3) { cmpRecord(S.pos.entry || px.coin, info, null, true); S.pos.cmpId = S.cmpOpen?.[S.cmpOpen.length - 1]?.id || 'none'; } cmpTick(px.coin, prev); } catch (e) { S.cmpErr = String(e.message).slice(0, 80); }
  try { momSettle(px.coin); } catch (e) {}
  if (Number.isFinite(S.confidence)) { const ct = S.confTrail ||= []; if (!ct.length || now() - ct[ct.length - 1][0] >= 5 * 60e3) { ct.push([now(), S.confidence]); if (ct.length > 13) ct.shift(); } }
  const T = live || paper;

  if (S.pos) {
    const p = S.pos; p.last = px.coin; p.value = p.qty * px.coin;
    trackPos(p, px.coin);
    if (p.unresolved) { // review B: coins not found in the wallet; held for reconciliation, not closed as a $0 sale
      S.waiting = 'Coins not found in the wallet: held for reconciliation (' + p.unresolved.why + ')';
      if (live && now() - (p.unresolved.checkAt || 0) > 10 * 60e3) { p.unresolved.checkAt = now(); let t = null; try { t = await live.tokBal(true); } catch (e) { try { t = await live.jupBal(); } catch (e2) {} } if (t && t.raw > 0n) { log('Coins are back in view (' + t.ui + '): normal management resumes.'); p.qty = t.ui; p.unresolved = null; S.alert = null; } }
      if (p.unresolved) return;
    }
    if (process.env.MOCK_LIVE && p.testPlace && !p.ltpTried) { await ltpPlace(p, info); } // tests only: run the placement right after a booked buy
    if (live && !p.ltp && !ltpBusy && live.ltp && now() - (S.ltpProbeAt2 || 0) > 24 * 3.6e6) { ltpBusy = ltpProbe(p, info).catch(() => {}).finally(() => { ltpBusy = null; }); } // ltp-probe: read-only, never signs
    if (live && p.ltp) { await ltpTick(p, px); if (S.pos !== p) return; if (p.ltp?.stuck) return; }
    const ex = exitReason(p, px.coin, prev, info);
    if (!ex && S.exitPending) { log('The sell reason cleared (' + S.exitPending.why + '), so the failed-sell retries stop.'); S.exitPending = null; }
    // Dec 3 review fix: failed sells cost a network fee each time (388 failures cost about $5.15). After 3 quick tries,
    // wait 1, 2, 4, 8... up to 30 min between tries, and only one try per 30 min once 20 have failed today. No adds meanwhile.
    if (S.exitPending?.capped && S.exitPending.capDay !== S.day.key) { S.exitPending.capped = false; S.exitPending.nextAt = 0; } // new day, new $0.25
    if (ex && S.exitPending?.capped && live) {
      // Owner (Dec 3): this coin used up its $0.25 a day for failed sells. Paid retries stop for THIS coin only (every
      // other bot keeps trading). Every 10 min a free check reads the real balance and asks for a sell quote; when that
      // looks sellable, one paid try is allowed.
      const P = S.exitPending;
      if (now() - (P.checkAt || 0) < 10 * 60e3) { S.waiting = 'Sell paused for this coin: failed-sell fees hit $0.25 today. Checking every 10 min if it can sell'; return; }
      P.checkAt = now();
      const c = await live.sellCheck().catch(e => ({ok: false, why: e.message}));
      if (!c.ok) { S.waiting = 'Sell paused for this coin (fee cap). Free check: ' + c.why + '. Next check in 10 min'; return; }
      log('Free check passed (' + c.why + '): one more sell try for ' + cfg.coinName + '.');
      P.capped = false; P.nextAt = 0;
    }
    if (ex && S.exitPending && now() < S.exitPending.nextAt) {
      S.waiting = 'Sell failed ' + S.exitPending.fails + ' times (' + S.exitPending.why + '). Next try in ' + Math.ceil((S.exitPending.nextAt - now()) / 60e3) + ' min';
      return;
    }
    if (ex) {
      try {
        const frac = ex[2] || 1;
        if (live && (p.ltp || ltpBusy) && frac >= 1) { // Job 1c: cancel the limit order first, then the usual market sell
          if (ltpBusy) await ltpBusy;
          const g = p.ltp ? await ltpRelease(p, px) : 'back';
          if (g === 'closed' || S.pos !== p) return;
          if (g === 'stuck') {
            p.ltp.stuck = true; p.forceExit = ex[0]; p.ltp.checkAt = now();
            const inOrder = Number(ltpLeft(p.ltp)) / 10 ** p.ltp.dec, free = p.qty - inOrder;
            S.alert = cfg.coinName + ': ' + ex[0] + ', but the Jupiter limit order could not be cancelled (' + (p.ltp.err || '?') + '). ' + (free > p.qty * 0.01 ? 'Selling the coins in the wallet now; ' : '') + 'retrying the cancel every 30 s.';
            log('ALERT: ' + S.alert);
            if (free > p.qty * 0.01) {
              live.setSwapLabel?.('sell', ex[0], px.coin);
              const r = await T.sell({...p, qty: free}, px.coin, info, true, px.sol, 1);
              S.pendingTx = null; decide('sell', {why: ex[0] + ' (wallet part, limit order stuck)', frac: free / p.qty, out: r.out, sig: r.sig});
              bookSale(p, r.out, r.soldQty ?? free, ex[0] + ' (coins outside the limit order)', r.sig, px, false, r.feeLamports != null && px.sol ? r.feeLamports / 1e9 * px.sol : 0);
            }
            save(); return;
          }
        }
        live?.setSwapLabel?.('sell', ex[0], px.coin);
        S.exitTiming = {limited: 0}; PRIO.postMessage({type: 'exit', id: STATE_FILE, until: now() + 45e3}); exitsNow.set(STATE_FILE, now() + 45e3);
        let r; try { r = await T.sell(p, px.coin, info, !!ex[1], px.sol, frac); } finally { PRIO.postMessage({type: 'exitDone', id: STATE_FILE}); exitsNow.delete(STATE_FILE); }
        if (S.lastSwapTiming) { const t = S.lastSwapTiming; log('Sell timing: quote ' + (t.triggerToQuoteMs / 1000).toFixed(1) + ' s, send ' + (t.quoteToSendMs / 1000).toFixed(1) + ' s, confirm ' + (t.sendToConfirmMs / 1000).toFixed(1) + ' s (total ' + (t.totalMs / 1000).toFixed(1) + ' s' + (t.rateLimited ? ', ' + t.rateLimited + ' rate-limit refusals' : '') + ', via ' + (t.rpc || 'Solana') + '). Price when triggered ' + px.coin.toPrecision(4) + '.'); t.triggerPrice = px.coin; }
        S.pendingTx = null; // booked from its own transaction just below
        decide('sell', {why: ex[0], frac, out: r.out, sig: r.sig});
        const xr = execRecord('sell', px.coin, r.out, r.soldQty ?? p.qty * frac, r);
        if (bookSale(p, r.out, r.soldQty ?? p.qty * frac, ex[0], r.sig, px, frac >= 1, r.feeLamports != null && px.sol ? r.feeLamports / 1e9 * px.sol : 0) === false) return;
      } catch (e) {
        if (/0x1788|insufficient/i.test(e.message)) S.sellShrink = (S.sellShrink || 0) + 1;
        if (e.missing) { p.unresolved = {since: now(), why: e.message.slice(0, 120), checkAt: now()}; S.alert = cfg.coinName + ': ' + e.message; log('ALERT: ' + S.alert); decide('coins_missing', {why: e.message}); return; }
        if (e.unconfirmed || e.pending) { log(e.message); return; } // outcome tracked by signature (settlePending), not a failure
        if (/^Not (sent|signed)/.test(e.message) && !/free test run/.test(e.message)) { S.alert = cfg.coinName + ' wants to sell (' + ex[0] + ') but ' + e.message.replace(/^Not (sent|signed): /, '') + '. Watching and retrying every check.'; if (now() - (S.alertLogAt || 0) > 5 * 60e3) { S.alertLogAt = now(); log('ALERT: ' + S.alert); } }
        // Only a transaction that reached Solana and failed costs a fee (review A3: judged by the error object, not its text).
        const paid = e.onchain === true;
        const P = S.exitPending ||= {since: now(), fails: 0, why: ex[0], nextAt: 0};
        P.why = ex[0];
        if (paid) {
          // each failed attempt that reaches Solana costs about 0.000305 SOL (base fee + priority fee)
          P.fails++; S.day.sellFails = (S.day.sellFails || 0) + 1; S.day.failFeeUsd = (S.day.failFeeUsd || 0) + 0.000305 * (px.sol || 0);
          const waitMin = P.fails <= 3 ? 0 : Math.min(30, 2 ** (P.fails - 4));
          P.nextAt = now() + waitMin * 60e3;
          if (S.day.failFeeUsd >= 0.25) {
            P.capped = true; P.checkAt = now(); P.capDay = S.day.key;
            S.alert = 'Sell of ' + cfg.coinName + ' keeps failing: ' + S.day.sellFails + ' failed tries today cost ' + usd(S.day.failFeeUsd) + '. Paid retries stopped for this coin only; a free check every 10 min retries once it looks sellable.';
            log('ALERT: ' + S.alert);
          } else if (waitMin) { S.alert = 'Sell of ' + cfg.coinName + ' keeps failing (' + P.fails + ' times, ' + usd(S.day.failFeeUsd) + ' in fees today). Next try in ' + waitMin + ' min.'; log('ALERT: ' + S.alert); }
        }
        decide('sell_failed', {why: ex[0], paid, err: e.message.slice(0, 160), stage: e.stage || null, rateLimited: !!e.rateLimited, provider: e.provider || null});
        { const F = S.failStages ||= {}; const k = (e.stage || 'unknown') + (e.rateLimited ? ' (rate limit)' : ''); F[k] = (F[k] || 0) + 1; }
        log('Sell failed at step "' + (e.stage || '?') + '"' + (e.rateLimited ? ' (rate limit)' : '') + ', will retry: ' + e.message);
      }
    }
    S.waiting = S.pos ? 'Holding' : 'Just sold';
    if (S.pos && !S.exitPending) { // Dec 3 review fix: never add to a trade while its sell is failing
      const C = confidence(px.coin, info); S.confidence = C.score; S.confOld = C.scoreOld; S.confAdj = C.adj; S.confNoRug = C.scoreNoRug; S.confWhy = C.why; S.lowConfSince = 0; if (S.pos.conf80) S.pos.cfLowSince = C.score < CONF80_EXIT ? (S.pos.cfLowSince || now()) : 0;
      await refreshMarket();
      try { holdRecheck(S.pos, px.coin, info, C); } catch (e) {}
      try { const L = JSON.parse(fs.readFileSync(new URL('./sellnow.json', import.meta.url), 'utf8'));
        for (const o of Array.isArray(L) ? L : []) if (o.mint === cfg.contract && S.pos.at < Date.parse(o.before) && !S.pos.ownerSell && !(S.ownerSellDone || []).includes(o.id)) {
          if (o.minPct != null && !(px.coin >= S.pos.entry * (1 + o.minPct / 100))) { if (now() - (S.ownerSellSaid || 0) > 10 * 60e3) { S.ownerSellSaid = now(); log('Owner sale (' + o.id + ') waits: price is under its floor (+' + o.minPct + '% over the buy).'); } continue; }
          S.pos.ownerSell = o.id; (S.ownerSellDone ||= []).push(o.id); log('Owner asked to sell this trade now (' + o.id + '): selling at the market.'); decide('owner_sell', {id: o.id}); } } catch (e) {}
      if (!exitBusy() && STEPADD && !S.pos.ownerPlan && !S.pos.dbo) await stepAdd(S.pos, px, info, T);
      if (!exitBusy() && S.pos && !S.pos.ownerPlan && !S.pos.dbo) await maybeAdd(S.pos, px, info, C, T);
    }
    return;
  }
  if (live && !S.pos && !exitBusy() && now() - (S.adoptAt || 0) > (process.env.STATE_ROOT ? 10 : 2) * 60e3) { // every 10 min on the server: ~25 bots share one Solana connection
    S.adoptAt = now();
    try {
      // Dec 3 review fix: a busy Solana server used to make this fail silently, so leftovers were never picked up.
      // Now Jupiter's balance read is the backup, failures are logged, and it retries in 2 min instead of 10.
      let t = await live.tokFromFeed(); if (!t) { try { t = await live.tokBal(); } catch (e) { t = await live.jupBal(); } }
      if (!t) throw new Error('no balance reading from Solana or Jupiter');
      const val = t.ui * px.coin;
      if (val >= 0.5) {
        // Cost basis: what was really paid (from the chain) when we know it; otherwise today's value, marked as such.
        let known = ADOPT_COST[MINT];
        // MB-54 (Dec 3): the server keeps every buy the moment it fills; a buy of this coin in the last 3 days gives the
        // real cost (in proportion if part of it was already sold).
        if (!known && process.env.FILL_FEED) { try { const fl = await getJSON(process.env.FILL_FEED + '?mint=' + MINT); const b = (Array.isArray(fl) ? fl : []).filter(f => f.kind === 'buy' && f.qty > 0 && f.usd > 0 && now() - f.at < 72 * 3.6e6).pop();
          if (b) known = {qty: b.qty, usd: b.usd, why: 'from its buy at ' + new Date(b.at).toISOString().slice(11, 16) + ' UTC (' + (b.sig || 'no sig').slice(0, 8) + '…), saved by the server'}; } catch (e) {} }
        const cost = known ? Math.min(1, t.ui / known.qty) * (known.usd ?? known.sol * known.solPrice) : val;
        // Stops and targets count from the price when it was found (a stop measured from the old buy would sell at once).
        // Review B (MB-39): without a real buy cost the cost is UNKNOWN. Its result is shown as "cost unknown", never counted as profit or loss.
        S.pos = {cost, qty: t.ui, entry: px.coin, peak: px.coin, last: px.coin, at: now(), sig: null, adopted: true, costUnknown: !known, costSource: known ? known.why : 'unknown (value when found, used only for sizing)', rulesVersion: RULES_VERSION};
        decide('adopted', {qty: t.ui, val, costUnknown: !known});
        log('Found ' + cfg.coinName + ' worth ' + usd(val) + ' in the wallet with no trade recorded. Now managing it with the normal stop loss and targets, counted from today\'s price. Cost basis ' + usd(cost) + ' (' + S.pos.costSource + ').');
        return;
      }
    } catch (e) { S.adoptAt = now() - 8 * 60e3; log('Couldn\'t check the wallet for leftover ' + cfg.coinName + ' (' + String(e.message).slice(0, 80) + '). Trying again in 2 min.'); }
  }
  await refreshMarket();
  { const C0 = confidence(px.coin, info); S.confidence = C0.score; S.confOld = C0.scoreOld; S.confAdj = C0.adj; S.confNoRug = C0.scoreNoRug; S.confWhy = C0.why; S.strongBuy = null;
    // Owner (Dec 3): a bounce bot that sits under 40 confidence with no trade for 30+ min can give its slot to a better setup (server.mjs).
    S.lowConfSince = C0.score < 40 ? (S.lowConfSince || now()) : 0; }
  try { S.planPreview = planPreview(px.coin, info); } catch (e) { S.planPreview = null; } // plan-v1: hunt coins show their plan before a buy (notes only)
  // Confidence V3 (shadow only, no money): scored every tick while not holding, logs "would buy" moments and how they turned out.
  try { S.opp = {type: 'retired', v: OPP_VERSION, why: 'opp-v1 retired Dec 4 (owner-approved); opp-v2 replaces it; history kept'}; try { S.opp2 = classifyOpp2(px.coin, info); } catch (e) { S.opp2 = {v: 'opp-v2', primary: 'error', why: String(e.message).slice(0, 80)}; } S.v3 = confV3(px.coin, info); v3Shadow(px.coin, info); } catch (e) { S.v3 = {score: null, err: String(e.message).slice(0, 80)}; }
  const why = canBuy(px.coin, info) || (exitBusy() ? 'Waiting a moment: another bot is selling (sells get the data limits first)' : null);
  S.waiting = why || 'Buying';
  trackRejects(px.coin, why); ppSettle(px.coin); try { cmpRecord(px.coin, info, why); } catch (e) { S.cmpErr = String(e.message).slice(0, 80); }
  { const cat = (why || 'buy').split(/[(:0-9$]/)[0].trim().slice(0, 60); if (cat !== S.lastSkipCat) { S.lastSkipCat = cat; decide('reason', {why: why || 'all checks passed', price: px.coin, conf: S.confidence ?? null}); } }
  if (why) return;
  // Owner (Dec 2): no fixed dollar buys. Every buy is a share of the TOTAL balance (SOL + coins held in the bot wallet):
  // 10% normally, 25% on a strong signal, half in a down market. Never under $3. Uses the whole balance except ~0.022 SOL kept for fees.
  // It grows automatically as the balance grows.
  const cash = await T.balanceUsd(px.sol);
  const bal = cash; // owner (Dec 3): no $20 cash reserve. balanceUsd already keeps 0.022 SOL back for fees and coin-account rent
  const total = Math.max(cash, (live && now() - (S.walletTotalAt || 0) < 15 * 60e3 ? S.walletTotalUsd : null) || 0, live ? cash + openTradesUsd() : 0); // Dec 3: was cash-only when the wallet read failed
  // Owner (Dec 3): size by confidence. High (75+) = 25% of the total balance, medium (50-74) = 15%, low = 10%.
  // A down market halves only low/medium buys. Brand-new coins top out at 15%.
  const C = confidence(px.coin, info); S.confidence = C.score; S.confOld = C.scoreOld; S.confAdj = C.adj; S.confNoRug = C.scoreNoRug; S.confWhy = C.why;
  // min80-v1 (owner Dec 10 11:37 AM CT "OK, let's make that change" to "buys need confidence 80+"; 78 real trades: under 80 = 40 trades -$28.62,
  // 80+ = 35 trades +$4.44): every first buy (all buy types) needs confidence 80+ at the moment of buying. Env MIN80=off reverts.
  if (MIN80_ON && C.score < MIN80 && !S.ownerBuy && !S.dboBuy) { if (S.lastMin80 !== C.score) { S.lastMin80 = C.score; decide('min80_block', {v: MIN80_V, conf: C.score}); } S.waiting = 'Needs confidence ' + MIN80 + '+ to buy (now ' + C.score + ')'; S.hybFill = null; S.updhBuy = null; S.dipBuy = null; S.momBuy = null; return; }
  // evgate-v1 (owner Dec 11 4:26 PM CT, "Yes" to "skip buys when the trade plan expects a loss"; PENGUIN bought with its own plan
  // saying expected -$0.82 and lost -$3.17): no first buy when the plan's expected profit for this buy type is negative, i.e. the
  // average after-fee result of the past whole trades of the same type (5+ trades; plan-v1 numbers) is under 0. Under 5 past
  // trades the plan uses goal minus fees, so it isn't blocked. Owner one-time buys skip it. Env EVGATE=off reverts.
  if (EVGATE && !S.ownerBuy && !S.buyNow && !S.dboBuy) { const type = buyTypeOf({mom: !!S.momBuy, dip: !!S.dipBuy, bounce: !!S.bounceBuy, updh: !!S.updhBuy}), E = evOf(type);
    if (E.pct != null && E.pct < 0) { const k = type + ':' + E.n; if (S.lastEvBlock !== k) { S.lastEvBlock = k; decide('ev_block', {v: 'evgate-v1', type, n: E.n, pct: E.pct, conf: C.score}); log('Buy skipped (evgate-v1): the plan expects a loss, ' + type + ' buys averaged ' + E.pct + '% after fees over the last ' + E.n + ' trades.'); }
      S.waiting = 'Skipped: ' + type + ' buys expect a loss (' + E.pct + '% average over the last ' + E.n + ')'; S.hybFill = null; S.updhBuy = null; S.dipBuy = null; S.momBuy = null; S.bounceBuy = null; return; } }
  // max2-v1 (owner Dec 10 11:39 AM CT "just for today, can we limit two buys at a time so two active trades at a time and they
  // can use the full balance"): until midnight CT tonight, no new buy while 2+ live trades are open (open trades are never sold
  // to make room); a buy uses the free cash split over the open slots left (1 slot left = all free cash). Env MAX2=off reverts.
  const max2 = MAX2_ON && now() < MAX2_UNTIL; let open2 = 0;
  if (max2) { open2 = openTradesCount(); if (open2 >= 2) { if (S.lastMax2 !== open2) { S.lastMax2 = open2; decide('max2_block', {v: MAX2_V, open: open2}); } S.waiting = 'Today only: max 2 open trades (now ' + open2 + ' open). Waits for one to close.'; S.hybFill = null; S.updhBuy = null; S.dipBuy = null; S.momBuy = null; return; } }
  // Rules 2026-12-04c (owner-approved Dec 4 ~08:06 CT; Muse checklist #4): the demand and climax points may help a buy
  // pass but NEVER raise its size. Size uses min(score, scoreOld); a negative adjustment can still shrink it. The same
  // score drives the down-market halving and the high-confidence flag. See sizeScore() in bot/xs.mjs.
  let CS = C; if (S.updhBuy) { updhSizing = true; try { CS = confidence(px.coin, info); } finally { updhSizing = false; } } // updh-v1: size with the market counted (buy amounts unchanged)
  const sz = sizeScore(Math.min(C.score, CS.score), Math.min(C.scoreOld, CS.scoreOld)); S.confSize = sz;
  let pct = sizePct(sz, cfg.buyPct);
  if (cfg.kind === 'new') pct = Math.min(pct, 15);
  const halve = S.downMarket && sz < 75;
  let spend = total * pct / 100;
  if (halve) spend *= 0.5;
  const big85 = cfg.kind !== 'new' && big85Spend(spend, sz, bal) > spend; if (big85) spend = big85Spend(spend, sz, bal); // big85-v2 (owner): size score 85+ = 75% of free cash (never less than the normal size)
  if (THIN?.sizeMult) { spend *= THIN.sizeMult; log('Thin-coin note for ' + THIN.name + ': buying ' + Math.round(THIN.sizeMult * 100) + '% of the normal size (' + THIN.why + ').'); }
  if (S.afterRug) spend *= 0.5; // first buy after a rug sell: half size
  if (spend < 3 && bal >= 3) spend = 3; // owner (Dec 3): spend the cash. A small calculated size buys the $3 minimum instead of skipping
  const max2Size = max2 && bal > 0 && bal / (2 - open2) > spend; if (max2Size) spend = bal / (2 - open2); // max2-v1: split free cash over the slots left
  spend = Math.min(spend, bal);
  // Owner (Dec 3, 1:32 PM CT, A): once the wallet is over $150, a buy is staged: 40% now, then 25% / 20% / 15% of the
  // planned size as adds, each needing the same fresh evidence as any add. Below $150 the later stages would fall under
  // the $3 minimum, so buys stay single.
  // nocap-v1 (owner Dec 6 10:13 AM CT "No cap. change it now"): no fixed $20 on the first buy; the confidence % of the
  // whole account sizes it (25% at 75+, 15% at 70-74). COIN_CAP=on brings the $20 back.
  const capped20 = COIN_CAP_ON && spend > COIN_CAP_USD; if (COIN_CAP_ON) spend = capFirstBuy(spend);
  let stage = null;
  if (total >= (cfg.stagedFromUsd ?? 150) && spend * 0.15 >= 3) { stage = {max: spend, next: [0.25, 0.20, 0.15]}; spend = spend * 0.4; }
  if (max2Size) stage = null;
  if (big85) stage = null; // big85-v1: one $50 buy, not staged
  if (S.momBuy) { spend = Math.min(COIN_CAP_ON ? COIN_CAP_USD : max2Size ? bal / (2 - open2) : big85 ? big85Spend(total * pct / 100, sz, bal) : total * pct / 100, bal); stage = null; } // nocap-v1 (owner "It depends on the confidence score"): momentum = the confidence % of the account (25/15/10), no $ cap // momentum (owner: "dont cap it to 10"): the $20 per-coin cap, one buy, no adds
  if (S.dboBuy) stage = null; // dbo-live-v1: normal confidence-sized buy, one buy, no stages or adds
  if (S.ownerBuy) { pct = S.ownerBuy.pct || 20; spend = Math.min(total * pct / 100, bal); stage = null; } // ownerbuy-v1: owner's size, one buy, no stages
  if (live) { const f = await fenceProblem('buy'); if (f) { S.waiting = 'Waiting: ' + f; return; } } // fencing before any cash is reserved
  let rsvNote = '';
  if (live && spend >= 3) { try { const R = reserveCash(spend, bal, 'buy'); if (R.grant < spend - 0.01) rsvNote = ', cut to ' + usd(R.grant) + ' because other bots have ' + usd(R.others) + ' reserved'; spend = R.grant; } catch (e) { S.waiting = 'Waiting for the shared cash reservation (' + e.message + ')'; return; } }
  if (sz >= 75) S.strongBuy = 'confidence ' + C.score + '/100' + (sz < C.score ? ', sized from ' + sz + ' (before demand points)' : '') + ' (' + C.why + ')';
  if (spend < 3) { if (live) releaseCash(0); if (rsvNote) { S.waiting = 'Cash on hand is reserved by other bots buying right now' + rsvNote; return; } S.waiting = bal < 3 ? 'Not enough cash in the wallet (' + usd(bal) + ' after the SOL kept for fees)' : 'Buy size ' + usd(spend) + ' (' + pct + '% of ' + usd(total) + (halve ? ', halved for the down market' : '') + ') is under the $3 minimum'; return; }
  S.buyPlan = usd(spend) + ' = ' + pct + '% of the ' + usd(total) + ' balance' + (halve ? ', halved for the down market' : '') + (max2Size ? ', today only: free cash split over ' + (2 - open2) + ' open slot' + (2 - open2 > 1 ? 's' : '') + ' (max 2 trades)' : '') + (big85 ? ', ' + BIG85_CASH_PCT + '% of free cash at confidence ' + BIG85_CONF + '+ (owner rule)' : '') + (S.afterRug ? ', halved after a rug sell' : '') + (capped20 ? ', capped at the $20 per-coin limit' : '') + (!capped20 && !big85 && spend < total * pct / 100 * (halve ? 0.5 : 1) - 0.01 ? ', capped by cash on hand' : '') + rsvNote + (stage ? ', first 40% of a staged ' + usd(stage.max) + ' position' : '') + ', confidence ' + C.score + '/100';
  try {
    // Limit buy: never pay more than the buy level, and never more than buySlippagePct over the price just checked.
    // Dec 3 fix: the cap used to be min(buy level, price + 1%), but the check compares the WORST fill (price + 1% slippage
    // tolerance + fees), so near the buy level every quote failed ("Worst possible fill above the limit") and FLOAT never bought.
    // Now: the buy level, or price + slippage + 1.5% room, whichever is higher, never more than 3% over the price just checked.
    const limit = Math.min(px.coin * 1.03, Math.max(S.buyAt || 0, px.coin * (1 + (BUY_SLIP() + 1.5) / 100)));
    live?.setSwapLabel?.('buy', S.buyPlan, px.coin);
    let r; try { r = await T.buy(spend, px.coin, info, px.sol, limit); } catch (e) { if (live) releaseCash(e.pending || e.unconfirmed ? 24 * 3.6e6 : 0); throw e; } // ChatGPT #18: an unresolved buy keeps its cash until settlePending knows the outcome
    if (live) releaseCash(60e3);
    S.pendingTx = null;
    const h24 = high24();
    if (r.rentSol) { S.rentLog = [...(S.rentLog || []), {at: now(), sig: r.sig, sol: r.rentSol, usd: r.rentUsd}].slice(-20); }
    S.pos = {noMinLoss: MINLOSS_NEW_OFF || undefined, cost: r.cost, qty: r.qty, entry: r.entry, peak: r.entry, low: r.entry, last: px.coin, at: now(), sig: r.sig, limit, rentSol: r.rentSol || 0, seen: px.coin, qtyBuy: r.qty, capIn0: r.cost, buyFeeUsd: r.feeLamports != null && px.sol ? r.feeLamports / 1e9 * px.sol : null, rentUsd: r.rentUsd || 0,
      capIn: r.cost, outSoFar: 0, parts: [], addLog: [], rulesVersion: RULES_VERSION, wkStop: WKSTOP ? wkStopFor(r.entry) : null, swStop: (() => { const sw = hourSwing(); return sw ? {v: SWSTOP_VERSION, swing: Math.round(sw.pct * 100) / 100, src: sw.src, pct: swingStopFor(sw.pct, swCeilFor(cfg.contract), swMinFor(cfg.contract)), ceil: swCeilFor(cfg.contract), min: swMinFor(cfg.contract)} : null; })(),
      ctx: {conf: S.confidence ?? null, confWhy: S.confWhy ?? null, ch24h: info?.ch24h ?? null, ch1h: info?.ch1h ?? null, liq: info?.liq ?? null, fromHigh24: h24 ? Math.round((1 - px.coin / h24) * 1000) / 10 : null, noise: noisePct(),
        mktUp: S.market && !S.market.unknown ? Math.round(S.market.up1h * 100) : null, mktMed1h: S.market?.med1h ?? null, down: !!S.downMarket, bounce: !!S.bounceBuy, plan: S.buyPlan, rules: RULES_VERSION, conf: S.confidence ?? null, confOld: S.confOld ?? null, confSize: S.confSize ?? null, adj: S.confAdj ?? null}};
    if (stage) S.pos.stage = stage;
    if (S.momBuy) { const M = S.momBuy, stop = Math.min(r.entry * 0.96, Math.max(M.stop, r.entry * 0.82));
      S.pos.mom = {v: MOM_VERSION, why: M.why, stop, cost: S.momCost || null, fillVsSignalPct: M.price ? +((r.entry / M.price - 1) * 100).toFixed(2) : null}; S.pos.stopFloor = stop; S.pos.ctx.mom = true; S.momBuy = null;
      log('MOMENTUM BUY: ' + M.why + '. Stop ' + mcOrPx(stop) + ' (' + ((stop / r.entry - 1) * 100).toFixed(1) + '%). Break-even once +' + MOM_BE_PCT + '%, then a ' + MOM_TRAIL_PCT + '% trailing stop once +' + MOM_TRAIL_AT + '%, no cap.'); }
    if (CONF80X && !S.dboBuy && (S.confidence ?? 0) >= 80) { S.pos.conf80 = {v: 'conf80-v1', at: now()}; const lvl = r.entry * (1 - CONF80_STOP / 100); if (S.pos.swStop) S.pos.swStop.pct = Math.max(S.pos.swStop.pct, CONF80_STOP); else S.pos.swStop = {v: 'conf80-v1', pct: CONF80_STOP}; if (S.pos.mom) { S.pos.mom.stop = Math.min(S.pos.mom.stop, lvl); S.pos.stopFloor = S.pos.mom.stop; } }
    if (S.hybFill) { S.pos.hyb = S.hybFill; S.pos.ctx.hyb = S.hybFill.how; log('PLANNED-ENTRY BUY (' + HYB_V + '): ' + S.hybFill.how + ' at ' + mcOrPx(S.hybFill.px) + ' (signal ' + mcOrPx(S.hybFill.sig) + ', planned ' + mcOrPx(S.hybFill.L) + ', waited ' + S.hybFill.waitMin + ' min).'); S.hybFill = null; }
    if (S.updhBuy) { S.pos.updh = S.updhBuy; S.pos.ctx.updh = true; log('UP-HOUR-AND-DAY BUY (' + UPDH_V + '): up ' + S.updhBuy.ch1h.toFixed(1) + '% this hour, ' + S.updhBuy.ch24h.toFixed(1) + '% today, confidence ' + S.updhBuy.conf + ' with the market left out.'); S.updhBuy = null; }
    if (S.dipBuy) { S.pos.dip = {v: DIP_VERSION, why: S.dipBuy.why, off: S.dipBuy.off, hi6: S.dipBuy.hi6}; S.pos.ctx.dip = true; S.pos.ctx.rules = RULES_VERSION + ' ' + DIP_VERSION; log('DIP BUY (' + DIP_VERSION + ', sub-$1M coin): ' + S.dipBuy.why + '. Normal stop and exits.'); S.dipBuy = null; }
    if (S.ownerBuy) { const O = S.ownerBuy, r2p = O.pxAtSignal && O.mcAtSignal ? O.pxAtSignal / O.mcAtSignal : null;
      S.pos.ownerPlan = {v: OWNERBUY_V, id: O.id, stop: r.entry * (1 - (O.stopPct ?? 10) / 100), halfPx: r2p && O.halfMc ? O.halfMc * r2p : null, allPx: r2p && O.allMc ? O.allMc * r2p : null, trailPct: O.trailPct ?? 7, be: !!O.beAfterHalf, halfMc: O.halfMc, allMc: O.allMc, stopPct: O.stopPct ?? 10};
      S.pos.noMinLoss = true; S.pos.ctx.ownerBuy = O.id; (S.ownerBuyDone ||= []).push(O.id);
      log('OWNER LIMIT BUY (' + O.id + '): MC was ' + mcM(O.mcAtSignal) + ' (target ' + mcM(O.maxMc) + ' or lower). Stop -' + S.pos.ownerPlan.stopPct + '%, half at ' + (O.halfMc ? mcM(O.halfMc) : '-') + ', rest trails ' + S.pos.ownerPlan.trailPct + '% or all at ' + (O.allMc ? mcM(O.allMc) : '-') + '.');
      decide('ownerbuy_fill', {id: O.id, entry: r.entry, cost: r.cost}); S.ownerBuy = null; }
    if (S.dboBuy) { const B = S.dboBuy; S.pos.dbo = {v: DBO_V, closeAt: B.closeAt, close: B.close, maxEntry: B.maxEntry, stopPx: B.stopPx, beAt: B.beAt ?? 0.15, be: B.be ?? 0.015, tpAll: B.tpAll ?? 0.30, peak: r.entry};
      S.pos.stopFloor = B.stopPx; S.pos.noMinLoss = true; S.pos.ctx.dbo = true; delete S.pos.conf80; (S.dboDone ||= []).push(B.key); S.dboDone = S.dboDone.slice(-20);
      log('BREAKOUT BUY (' + DBO_V + '): daily close ' + mcOrPx(B.close) + ', bought ' + mcOrPx(r.entry) + '. Stop ' + mcOrPx(B.stopPx) + ' (' + ((B.stopPx / r.entry - 1) * 100).toFixed(1) + '%), break-even +' + (S.pos.dbo.be * 100).toFixed(1) + '% once +' + Math.round(S.pos.dbo.beAt * 100) + '%, sells all at +' + Math.round(S.pos.dbo.tpAll * 100) + '%.');
      decide('dbo_fill', {key: B.key, entry: r.entry, cost: r.cost}); S.dboBuy = null; }
    S.pos.thesis = makeThesis(S.pos, C, pct, total);
    try { S.pos.plan = makePlan(S.pos, info); log('TRADE PLAN (' + PLAN_V + '): ' + S.pos.plan.text); } catch (e) { log('Trade plan note failed: ' + e.message); }
    decide('buy', {cost: r.cost, qty: r.qty, entry: r.entry, sig: r.sig, ctx: S.pos.ctx, thesis: S.pos.thesis});
    S.pos.exec = execRecord('buy', px.coin, r.cost, r.qty, r);
    if (process.env.FILL_FEED) fetch(process.env.FILL_FEED, {method: 'POST', body: JSON.stringify({mint: MINT, kind: 'buy', qty: r.qty, usd: r.cost, sig: r.sig || null, at: now()}), signal: AbortSignal.timeout(5000)}).catch(() => {}); // MB-54
    if (S.bounceBuy) {
      S.pos.bounce = {sup: S.bounceBuy.sup, res: S.bounceBuy.res, stop: S.bounceBuy.stop, legs: 0};
      log('Bounce buy: ' + S.bounceBuy.why);
    } else if (cfg.tpAtSwingHigh) { // sell at the last 1h swing high (resistance) if it comes before the % target
      const sw = swingHigh1h(), tgt = r.entry * (1 + cfg.takeProfitPct / 100);
      S.pos.tp = sw && sw > r.entry * 1.02 && sw < tgt ? sw : tgt;
      S.pos.tpWhy = S.pos.tp === tgt ? 'Take profit' : 'Take profit at resistance (last 1h swing high)';
    }
    S.day.buys++;
    if (S.afterRug) { S.pos.stopPct = Math.min(cfg.stopLossPct, 10); S.pos.afterRug = true; S.afterRug = false; log('Re-buy after a rug sell passed the re-check: half size, stop tightened to 10%.'); }
    if (S.buyNow) { S.buyNowDone = cfg.buyNowId; S.buyNow = false; log('That was the one-time buy the owner asked for.'); }
    if (S.strongBuy) { log('HIGH-CONFIDENCE BUY (25% of balance): ' + S.strongBuy); S.pos.strong = true; S.strongBuy = null; }
    { const pb = pullbackSetup(px.coin, info); if (pb) { log('PULLBACK BUY: up ' + pb.ch24h.toFixed(1) + '% day, ' + pb.ch6h.toFixed(1) + '% 6h, down ' + pb.ch1h.toFixed(1) + '% this hour; dip held above the hour low, buyers ' + Math.round(pb.buy5m) + ' vs sellers ' + Math.round(pb.sell5m) + ' (5 min)'); decide('pullback_buy', pb); } }
    log('BOUGHT ' + cfg.coinName + ' for ' + usd(r.cost) + ' (' + (S.buyPlan || '') + ')' + ' at ' + r.entry.toPrecision(4) + ' (limit ' + limit.toPrecision(4) + ', price seen ' + px.coin.toPrecision(4) + ', all-in fill ' + ((r.entry / px.coin - 1) * 100).toFixed(2) + '% vs seen)');
    if (live?.ltp && r.cost >= 10 && !S.pos?.mom && !S.pos?.dbo) { const P0 = S.pos; ltpBusy = ltpPlace(P0, info).catch(e => log('Limit take-profit error: ' + e.message)).finally(() => { ltpBusy = null; }); } // Job 1c
  } catch (e) { log((e.pending || e.unconfirmed ? 'Buy sent, outcome being checked: ' : 'Buy skipped: ') + e.message); }
}

// Trade thesis (Dec 3 assignment): what this buy is FOR, saved at entry. Record only: exits stay the bot's normal rules
// (rules v2, half-gain lock) until the owner approves timeframe-specific selling. A losing trade is never re-labelled
// a longer-term trade to avoid a stop.
// plan-v1 (owner Dec 9 10:54 PM CT "is the bot evaluating all notes from the losses ... developing a plan before it buys ...
// what each goal when it buys then track if it succeeded"): NOTES ONLY. At each buy, write down the buy type, why, the goal
// (target), the stop, the planned hold, the coin's own loss lessons it passed, and how trades with the same conditions did
// across ALL coins (audit-data/history.json, last 200 whole trades). At the close, score it: hit / partly / gave back / missed.
// Nothing here changes a buy or a sale.
const PLAN_V = 'plan-v1';
let planHistCache = {at: 0, P: []};
function planHist() {
  if (now() - planHistCache.at < 10 * 60e3) return planHistCache.P;
  let P = []; try { P = JSON.parse(fs.readFileSync(process.env.STATE_ROOT + '/audit-data/history.json', 'utf8')).positions || []; } catch (e) {}
  planHistCache = {at: now(), P: P.filter(x => x && x.pnl != null && x.ctx)}; return planHistCache.P;
}
const buyTypeOf = c => c?.dbo ? 'breakout' : c?.mom ? 'momentum' : c?.dip ? 'dip' : c?.bounce ? 'bounce' : c?.updh ? 'up-hour-and-day' : 'confidence';
const EVGATE = process.env.EVGATE !== 'off'; // evgate-v1
function evOf(type) { const same = planHist().filter(x => buyTypeOf(x.ctx) === type && x.capIn > 0); return {n: same.length, pct: same.length >= 5 ? +(same.reduce((a, x) => a + x.pnl / x.capIn, 0) / same.length * 100).toFixed(1) : null}; }
function makePlan(p, info) {
  const c = p.ctx || {}, th = p.thesis || {}, type = buyTypeOf(c);
  const stopPct = p.stopFloor ? +((1 - p.stopFloor / p.entry) * 100).toFixed(1) : p.swStop?.pct ?? th.stopDistancePct ?? null;
  const target = th.targetPct ?? 15, minWinPct = +(((1.1 / (p.capIn || p.cost)) + 0.008) * 100).toFixed(1);
  const mktOk = c.mktUp != null && c.mktUp >= 40, hourUp = c.ch1h > 0, dayUp = c.ch24h > 0, cHi = (c.conf ?? 0) >= 75;
  const P = planHist(), stat = (label, f) => { const m = P.filter(f), w = m.filter(x => x.pnl > 0).length; return {label, n: m.length, wins: w, pnl: +m.reduce((a, x) => a + x.pnl, 0).toFixed(2)}; };
  const all = [
    stat('same buy type (' + type + ')', x => buyTypeOf(x.ctx) === type),
    stat(mktOk ? 'market 40%+ up' : 'weak market (under 40% up)', x => x.ctx.mktUp != null && (x.ctx.mktUp >= 40) === mktOk),
    stat(hourUp ? 'hour up' : 'hour not up', x => (x.ctx.ch1h > 0) === hourUp),
    stat(dayUp ? 'up on the day' : 'down on the day', x => (x.ctx.ch24h > 0) === dayUp),
    stat(cHi ? 'confidence 75+' : 'confidence under 75', x => ((x.ctx.conf ?? 0) >= 75) === cHi),
  ];
  // Expected profit (owner Dec 9 10:54 PM CT "How much profit does it expect to make ... did we beat expectation?"): the average
  // % result (after fees) of past whole trades of the same buy type x this trade's money in; under 5 such trades, the goal
  // minus ~1.4% round-trip cost. The goal profit (if it reaches the target) is shown too.
  const capIn = p.capIn || p.cost, same = P.filter(x => buyTypeOf(x.ctx) === type && x.capIn > 0), histPct = same.length >= 5 ? same.reduce((a, x) => a + x.pnl / x.capIn, 0) / same.length * 100 : null;
  const goalUsd = +(capIn * (target - 1.4) / 100).toFixed(2), expPct = +(histPct ?? (target - 1.4)).toFixed(1), expUsd = +(capIn * expPct / 100).toFixed(2);
  const expBasis = histPct != null ? 'average of the last ' + same.length + ' ' + type + ' trades' : 'goal minus ~1.4% fees (under 5 past ' + type + ' trades)';
  const lessons = (S.lessons2 || []).map(l => l.label), coinLosses = [...(S.reviews || []), ...(S.cmReviews || [])].filter(r => r.at).length;
  const why = [type === 'momentum' ? p.mom?.why : type === 'dip' ? p.dip?.why : type === 'bounce' ? p.bounce && 'bounce at support' : type === 'up-hour-and-day' ? 'up ' + (c.ch1h ?? '?') + '% this hour and ' + (c.ch24h ?? '?') + '% today' : 'confidence ' + (c.conf ?? '?'), p.hyb ? 'planned entry: ' + p.hyb.how : null].filter(Boolean).join('; ');
  const weak = all.filter(a => a.n >= 5 && a.pnl < 0).map(a => a.label);
  const text = type + ' buy (' + why + '). Expected profit ' + (expUsd >= 0 ? '+$' : '-$') + Math.abs(expUsd).toFixed(2) + ' (' + (expPct >= 0 ? '+' : '') + expPct + '% after fees, ' + expBasis + '). Goal: ' + (th.targetBasis || 'first sale') + ' at +' + target + '% (about ' + (goalUsd >= 0 ? '+$' : '-$') + Math.abs(goalUsd).toFixed(2) + ' after fees)' + (target < minWinPct ? '; it needs +' + minWinPct + '% to make the $1 minimum, so it holds past the resistance for that' : '; $1 minimum at +' + minWinPct + '%') + '; stop -' + stopPct + '%; planned hold ' + (th.expectedHold || '?') + '. Coin loss lessons checked: ' + (lessons.length ? lessons.join(', ') + ' (all passed)' : coinLosses ? coinLosses + ' loss review(s), no open lesson' : 'no losses on this coin') + (S.tune?.minConf ? '; tuned to confidence ' + S.tune.minConf + '+' : '') + '. How past trades did on all coins, by the conditions at the moment it filled' + (p.hyb ? ' (a planned limit fills on a dip, so the hour can turn down after the buy checks passed)' : '') + ': ' + all.map(a => a.label + ' ' + a.wins + '/' + a.n + ' won, ' + (a.pnl >= 0 ? '+$' : '-$') + Math.abs(a.pnl).toFixed(2)).join('; ') + (weak.length ? '. Caution, losing so far: ' + weak.join(', ') : '') + '.';
  return {v: PLAN_V, at: now(), type, why, capIn: +capIn.toFixed(2), expUsd, expPct, expBasis, goalUsd, targetPct: target, targetBasis: th.targetBasis || null, minWinPct, stopPct, hold: th.expectedHold || null, cls: th.cls || null, lessons, coinLosses, tunedMinConf: S.tune?.minConf || null, allCoins: all, caution: weak, text};
}
// plan-v1 preview for hunt coins (owner Dec 9 10:57 PM CT "What about the coins in the hunt?"): what a buy right now would
// plan: entry (the planned limit when one is resting), goal, stop, size and expected profit after fees. Notes only.
function planPreview(price, info) {
  if (S.pos || !(price > 0)) return null;
  const type = updh(info) ? 'up-hour-and-day' : 'confidence', entry = S.hyb?.L && S.hyb.L < price ? S.hyb.L : price;
  const res = S.levels?.resistance, target = res && res > entry * 1.02 ? Math.round((res / entry - 1) * 1000) / 10 : 15;
  const sw = hourSwing(), stopPct = sw ? swingStopFor(sw.pct, swCeilFor(cfg.contract), swMinFor(cfg.contract)) : swMinFor(cfg.contract);
  const total = S.walletTotalAt && now() - S.walletTotalAt < 6 * 3.6e6 ? S.walletTotalUsd : null, pct = sizePct(S.confidence ?? 0, cfg.buyPct), size = total ? +(total * pct / 100).toFixed(2) : null;
  const P = planHist(), same = P.filter(x => buyTypeOf(x.ctx) === type && x.capIn > 0), histPct = same.length >= 5 ? same.reduce((a, x) => a + x.pnl / x.capIn, 0) / same.length * 100 : null;
  const expPct = +(histPct ?? (target - 1.4)).toFixed(1);
  return {at: now(), type, entry, entryMc: S.mcap && price ? Math.round(S.mcap * entry / price) : null, planned: entry < price, targetPct: target, stopPct, sizePct: pct, size, expPct, expUsd: size ? +(size * expPct / 100).toFixed(2) : null, goalUsd: size ? +(size * (target - 1.4) / 100).toFixed(2) : null, expBasis: histPct != null ? 'last ' + same.length + ' ' + type + ' trades' : 'goal minus fees'};
}
function scorePlan(p, pnl) {
  const pl = p.plan; if (!pl) return null;
  const peakPct = +((p.peak / p.entry - 1) * 100).toFixed(1), reached = peakPct >= pl.targetPct, heldMin = Math.round((now() - p.at) / 60e3);
  const verdict = pnl == null ? 'unknown' : pnl >= 1 && reached ? 'hit' : pnl > 0 ? 'partly' : reached || peakPct >= pl.minWinPct ? 'gave back' : 'missed';
  const text = verdict === 'hit' ? 'Goal hit: reached +' + pl.targetPct + '% and kept ' + usd(pnl) : verdict === 'partly' ? 'Partly: made ' + usd(pnl) + ', best +' + peakPct + '% vs goal +' + pl.targetPct + '%' : verdict === 'gave back' ? 'Gave it back: was up +' + peakPct + '% (enough for the $1 goal) but closed ' + usd(pnl) : verdict === 'missed' ? 'Missed: best only +' + peakPct + '%, closed ' + usd(pnl) : 'Result unknown';
  const beat = pnl == null || pl.expUsd == null ? null : pnl >= pl.expUsd, vsExp = pnl == null || pl.expUsd == null ? '' : ' Expected ' + usd(pl.expUsd) + ', got ' + usd(pnl) + ': ' + (beat ? 'BEAT' : 'MISSED') + ' expectation by ' + usd(Math.abs(pnl - pl.expUsd)) + '.';
  return {...pl, result: {verdict, beat, vsExpUsd: pnl == null || pl.expUsd == null ? null : +(pnl - pl.expUsd).toFixed(2), peakPct, reachedTarget: reached, pnl: pnl == null ? null : +pnl.toFixed(2), heldMin, text: text + ' after ' + heldMin + ' min (planned ' + (pl.hold || '?') + ').' + vsExp}};
}
function makeThesis(p, C, pct, total) {
  const tf = S.tfConf || null, cls = tf?.best || (S.bounceBuy ? 'intraday' : 'intraday');
  const res = S.levels?.resistance, sup = S.levels?.support;
  const stopGuess = p.bounce?.stop || p.entry * (1 - stopCap(p) / 100), down = Math.min(stopCap(p), Math.max(0, (1 - stopGuess / p.entry) * 100));
  const up = res && res > p.entry ? (res / p.entry - 1) * 100 : 15;
  return {at: now(), cls, clsBasis: tf ? 'highest experimental timeframe score at entry' : 'no timeframe data: default', expectedHold: TF_HOLD[cls], entryConf: C.score, entryConfNoRug: C.scoreNoRug, entryV3: S.v3?.score ?? null, opportunity: S.opp ? {type: S.opp.type, why: S.opp.why, v: S.opp.v} : null, opportunity2: S.opp2 ? {primary: S.opp2.primary, why: S.opp2.why, labels: S.opp2.labels, conflicts: S.opp2.conflicts, reliability: S.opp2.reliability, f: S.opp2.f, v: S.opp2.v} : null, tf: tf ? {scalp: tf.scalp, intraday: tf.intraday, day: tf.day, swing: tf.swing} : null,
    reason: S.bounceBuy ? 'Bounce at support: ' + S.bounceBuy.why : 'Buy rule passed', indicators: C.why, market: S.market && !S.market.unknown ? Math.round(S.market.up1h * 100) + '% of top coins rising this hour' + (S.downMarket ? ' (down market)' : '') : 'no market reading',
    // ChatGPT #3: a target is not an expected return. Win rates per timeframe aren't measured yet, so no expected return is claimed.
    targetPct: Math.round(up * 10) / 10, targetBasis: res && res > p.entry ? 'next resistance' : 'first sale at +15%', stopDistancePct: Math.round(down * 10) / 10,
    rewardRisk: Math.round((up - 1.2) / (down + 1.2) * 100) / 100, expectedReturn: 'not calibrated yet (needs win rates per trade type)', v2: S.c2 ? {score: S.c2.score, status: S.c2.status, reliability: S.c2.reliability, execution: S.c2.execution, best: S.c2.best} : null,
    invalidation: 'stop hit' + (sup ? ', or price under support ' + sup.toPrecision(4) : '') + ', or a rug flag', profitMethod: 'third at +15%; from +8% the stop keeps half the best gain; 12% trailing stop; break-even floor +1.5%',
    allocPct: pct, allocUsd: Math.round(p.cost * 100) / 100, maxAllocPct: null, maxAllocUsd: PYR_CAP_USD, experimental: true};
}
// Pyramiding (owner approved, Dec 3). Only with high confidence (75+). Adds only into strength: the trade has to pull
// back at least 3% from its high, hold above the break-even stop, then make a NEW high. Each add is half the one before
// (first buy, then 1/2, then 1/4 of it: at most 2 adds). One coin never goes over 28% of the account. After every add
// the stop moves up so the whole position is at break-even or better (and under the pullback low that just held).
// Owner (Dec 3, 2:33 PM CT): the per-coin cap is a flat $20 (money in, first buy + adds), not 28% of the account.
const PYR_MAX_ADDS = 2, PYR_CAP_USD = COIN_CAP_USD;
const MAX2_V = 'max2-v1', MAX2_ON = process.env.MAX2 !== 'off', MAX2_UNTIL = Date.parse('2026-12-11T06:00:00Z'); // midnight CT Dec 10 -> 11
const MIN80_V = 'min80-v1', MIN80_ON = process.env.MIN80 !== 'off', MIN80 = 78; // min78 (owner Dec 10 9:15 PM CT "Move the confidence for Memes down to 78")
const ADD_NEEDS_CONF_RISE = false, ADD_MIN_CONF = 70; // addwin-v1/v2 (owner 10:23 PM CT): adds while confidence stays 70+; no rise/falling check
function trackPullback(p, price) {
  p.hi = Math.max(p.hi || p.entry, price);
  if (price <= p.hi * 0.97) { p.pb = true; p.pbLow = Math.min(p.pbLow ?? price, price); p.pbHi = p.pbHi ?? p.hi; }
}
// stepadd-v1 (owner Dec 5 9:09 AM CT: "No max as long as the trailing stop is set"): a winning trade adds $10 at every
// +15% step over its first buy price (+15%, +30%, +45%, ...), momentum trades included. Each add has its OWN 20% trailing
// stop from that add's best price and sells only that add's coins; the main trade keeps its own stops (the first-buy price
// stays the trade's entry, so no stop moves because of an add). No per-coin cap; limited by free cash, the owner's buy
// pause, the loss limits and the 60% breaker. Replay (58 runner trades): +$81 on 49 adds, mostly from the second half.
const COIN_CAP_ON = process.env.COIN_CAP === 'on'; // nocap-v1 (owner Dec 6 10:13 AM CT)
const MOM_KEEP = process.env.MOM_KEEP !== 'off'; // momkeep-v1 (owner Dec 5 10:42 PM CT)
const MOM_MIN_CONF = Number(process.env.MOM_MIN_CONF ?? 75);
const STEPADD = process.env.STEPADD !== 'off', // owner Dec 5 9:19 AM CT "Yes to all"
  STEPADD_USD = 10, STEPADD_STEP = Number(process.env.STEPADD_STEP ?? 5), STEPADD_TRAIL = Number(process.env.STEPADD_TRAIL ?? 8),
  // stepadd5-v1 (owner Dec 9 5:35 PM CT "add ... every 5%", "as long as the confidence is within five points of the original one",
  // "move the trailing stop till like 8% ... only on the extra buys"; Dec 9 11:02 PM CT "I told you earlier to change it"):
  // $10 add at every +5% over the first buy while confidence is no more than 5 points under the buy's; each add trails 8%.
  STEPADD_CONF_GAP = Number(process.env.STEPADD_CONF_GAP ?? 5);
const WKSTOP = process.env.WKSTOP === 'on'; // wkstop-off Dec 8 (was on since Dec 5 9:19 AM CT)
const TRAIL4 = process.env.TRAIL4 !== 'off', TRAIL4_AT = 4;
const LOSS_PAUSE_H = Number(process.env.LOSS_PAUSE_H ?? 6);
// updh-v1 (owner Dec 9 2:05 PM CT "this is the main perimeter right here so that rule needs to bypass the market"): a coin up
// 1%+ on the hour AND 1%+ on the day (not holding, $500K+) leaves the market out of its confidence (full market points, no
// weak-market penalty), so a weak market can't block it; it still needs confidence 70+, and it may buy without waiting for
// the bounce rule. Every safety check, late-buy, swing, loss lesson, loss pause, size rule and loss limit still applies.
const UPDH = process.env.UPDH !== 'off', UPDH_MIN1H = Number(process.env.UPDH_MIN1H ?? 1), UPDH_MIN24 = Number(process.env.UPDH_MIN24 ?? 1), UPDH_V = 'updh-v1';
let updhSizing = false; // while sizing an updh buy the market counts again, so the bypass never makes a buy bigger
// updh-vol-v1 (owner Dec 9 5:32 PM CT "do like 5000 ... yes to both", after EMBER: ~$1K/hour traded, one $5.5K sale gapped it -10%):
// the up-hour-and-day bypass also needs $5K+ traded (buys + sells) in the last hour. Coins in THIN_COINS carry their own,
// stricter bar and a smaller size on every buy (stop unchanged: wider stops lost more in replays). Env UPDH_MINVOL.
const UPDH_MINVOL = Number(process.env.UPDH_MINVOL ?? 5000);
const THIN_COINS = { // per-coin notes (owner: "make notes on EMBER ... if we played it again")
  '5dvXTZ5qwgafnHtwu3Ls3QrWx1U4LQsFeCuJgkk4QEC6': {name: 'EMBER', minVol1h: 20000, sizeMult: 0.5, why: 'Dec 9 5:04 PM CT: one $5.5K sale dropped it $997K -> $897K MC in a minute; stop -6.3% filled at -12.6% (-$3.02); usually $1-250 traded per minute'},
};
const THIN = THIN_COINS[MINT] || null;
function vol1h(info) { const b = Number(info?.buy1h), s = Number(info?.sell1h); return Number.isFinite(b) || Number.isFinite(s) ? (b || 0) + (s || 0) : null; }
function updhVolBar() { return Math.max(UPDH_MINVOL, THIN?.minVol1h || 0); }
function updhBase(info) { return UPDH && !updhSizing && !S.pos && info?.ch1h >= UPDH_MIN1H && info?.ch24h >= UPDH_MIN24 && info?.mcap >= MINMC_USD; }
function updh(info) { const v = vol1h(info); return updhBase(info) && v != null && v >= updhVolBar(); }
const CHASE_CONF = process.env.CHASE_CONF !== 'off'; // chase-conf-v1 (owner Dec 9 9:11 AM CT)
const LOSS_BAR = process.env.LOSS_BAR !== 'off';
// lessons-v2 (owner Dec 9 8:34 AM CT "Activate now / Real bot"): before buying a coin we've lost on, read its last 3 loss
// reviews. Each condition present in any of them must be the opposite now: weak market (<40% of top coins up) -> market 40%+;
// down on the day -> up on the day; hourly trend not up -> hourly trend up. A lesson ends after 2 winning sales of this coin
// since the newest loss that taught it. Brand-new coins have no reviews, so nothing applies. Env LESSONS2=off.
const LESSONS2 = process.env.LESSONS2 !== 'off', LESSONS2_V = 'lessons-v2';
// ban-v1 (owner Dec 9 8:36 AM CT "sell Claudia, and never buy it again"): coins in bot/banned.json (by contract) never buy.
const BAN_LIST = (() => { try { return JSON.parse(fs.readFileSync(new URL('./banned.json', import.meta.url), 'utf8')); } catch (e) { return []; } })(), BANNED = {has: m => BAN_LIST.some(b => b.mint === m && (!b.until || Date.parse(b.until) > Date.now()))}; // ban-until: timed entries end at `until`
function lessons2() {
  const losses = [...(S.reviews || []), ...(S.cmReviews || [])].filter(r => r.ctx && r.at).sort((a, b) => b.at - a.at).slice(0, 3), out = []; // coinmem-v1: other bots' losses on this coin count too
  const winsAfter = t => [...(S.closed || []), ...(S.cmWins || [])].filter(c => !c.partial && c.pnl > 0 && c.at > t).length;
  const add = (key, test, label) => { const r = losses.filter(test); if (!r.length) return; const last = Math.max(...r.map(x => x.at)); if (winsAfter(last) < 2) out.push({key, label, from: last}); };
  add('market', r => r.ctx.mktUp != null && r.ctx.mktUp < 40, 'market 40%+ (lost in a weak market)');
  add('day', r => r.ctx.ch24h != null && r.ctx.ch24h < 0, 'coin up on the day (lost on a down day)');
  add('hour', r => !(r.ctx.ch1h > 0), 'hourly trend up (lost with the hour not up)');
  return out;
}
function lessons2Gate(info) {
  const L = S.lessons2 = LESSONS2 ? lessons2() : []; if (!L.length) return null;
  const miss = [];
  for (const l of L) {
    if (l.key === 'market' && !(S.market && !S.market.unknown && S.market.up1h >= 0.40)) miss.push('market 40%+ (now ' + (S.market?.up1h != null ? Math.round(S.market.up1h * 100) + '%' : '?') + ')');
    if (l.key === 'day' && !(info?.ch24h > 0)) miss.push('up on the day (now ' + (info?.ch24h == null ? '?' : info.ch24h.toFixed(1) + '%') + ')');
    if (l.key === 'hour' && !(info?.ch1h > 0) && !pullbackSetup(info?.price ?? S.price, info)) miss.push('hourly trend up (now ' + (info?.ch1h == null ? '?' : info.ch1h.toFixed(1) + '%') + ')');
  }
  return miss.length ? 'Lesson from this coin\'s own losses: needs ' + miss.join(', ') : null;
}
// dip-v1 (owner Dec 9 4:45 AM CT "Add the dip buy rule now" + "only allow coins under 1 million to use that rule"): from the
// Dec 8 settings sweep. Buys a coin 15-20% under its 6-hour high on the first green completed 5-min candle (close above the
// previous close, after a candle that wasn't), 7 AM-7 PM CT only, market 40%+ of top coins up. ONLY for coins under $1M MC
// (floor DIP_MIN_MC); those coins can buy no other way. Normal size, normal swing stop (max -18%) and normal exits. Env DIP=off.
const DIP_ON = process.env.DIP !== 'off', DIP_VERSION = 'dip-v1', DIP_MIN_MC = Number(process.env.DIP_MIN_MC || 250e3), DIP_MAX_MC = 1e6; // dip stays $250K-$1M; under the $500K minimum it is the only way to buy
function closeOfBar(b) { let c = null; for (const [t, v] of S.hist || []) if (Math.floor(t / 300e3) === b) c = v; return c; }
function dipCheck(price, info) {
  const no = why => ({ok: false, why});
  if (!(info?.mcap >= DIP_MIN_MC && info.mcap < DIP_MAX_MC)) return no('not a $250K-$1M coin');
  const ctH = new Date(now() - 6 * 3.6e6).getUTCHours(); if (ctH < 7 || ctH >= 19) return no('dip rule runs 7 AM-7 PM CT only');
  if (!S.market || S.market.unknown || !(S.market.up1h >= 0.40)) return no('dip rule needs 40%+ of top coins up (now ' + (S.market?.up1h != null ? Math.round(S.market.up1h * 100) + '%' : '?') + ')');
  const hi6 = Math.max(0, ...(S.hi || []).filter(([t]) => t >= now() - 6 * 3.6e6).map(x => x[1])); if (!(hi6 > 0)) return no('no 6-hour high yet');
  const b = Math.floor(now() / 300e3), c1 = closeOfBar(b - 1), c2 = closeOfBar(b - 2), c3 = closeOfBar(b - 3);
  if (!(c1 > 0 && c2 > 0 && c3 > 0)) return no('waiting for 3 closed 5-min candles');
  const off = (1 - c1 / hi6) * 100;
  if (off < 15 || off > 20) return no('dip rule: ' + off.toFixed(1) + '% under the 6-hour high (needs 15-20%)');
  if (!(c1 > c2 && !(c2 > c3))) return no('dip rule: in the zone (' + off.toFixed(1) + '% under), waiting for the first green 5-min candle');
  if (now() - b * 300e3 > 90e3) return no('dip rule: green candle closed over 90 s ago, waits for the next one');
  return {ok: true, why: 'dip ' + off.toFixed(1) + '% under the 6-hour high, first green 5-min candle closed', off: +off.toFixed(1), hi6};
} // trail4-v1 (owner Dec 8 8:18 PM CT)
const KEEPHALF = process.env.KEEPHALF !== 'off', KEEPHALF_AT = 10, KEEPHALF_FRAC = 0.5; // keephalf-v1 (owner Dec 7 6:33 AM CT, real money)
function wkStopFor(entry) {
  const d = (S.bars?.d1 || []).filter(b => b[0] >= now() - 7 * 864e5).map(b => b[2]), h = (S.hist || []).map(x => x[1]);
  const lows = [...d, ...h].filter(v => v > 0); if (!lows.length || !(entry > 0)) return null;
  const wl = Math.min(...lows) * 0.98, cap = entry * 0.70;
  return {v: 'wkstop-v1', weekLow: Math.min(...lows), level: Math.max(wl, cap), byLow: wl >= cap};
}
// recheck-v1 (owner Dec 6 10:04 PM CT "leave notes and recommended action but don't change yet"): NOTES ONLY. When a trade's
// planned hold time passes (scalp 30 min, intraday 6 h, day 24 h, swing 7 days; then again every hold period), re-score it
// and record a verdict plus a recommended action on the trade. Nothing is bought, sold or moved because of it.
const RECHECK_FIRST = {scalp: 5 * 60e3, intraday: 30 * 60e3, day: 6 * 3.6e6, swing: 864e5};
const HOLD_MS = {scalp: 30 * 60e3, intraday: 6 * 3.6e6, day: 24 * 3.6e6, swing: 7 * 864e5};
function holdRecheck(p, price, info, C) {
  if (!p) return; // recheck-v2 (owner Dec 7 7:39 AM CT "all of the tokens"): momentum trades get notes too (they count as intraday, 6 h)
  // recheck-v3 (owner Dec 9 5:37 PM CT "the review should come when it first hits ... maybe do it in one hour stance ... if it's
  // scalping ... after five minutes"): first note at the START of the planned window (scalp 5 min, intraday 30 min, day 6 h,
  // swing 1 day), then every hour (scalp: every 5 min until 30 min, then hourly). Still notes only.
  const cls = p.thesis?.cls || 'intraday', first = RECHECK_FIRST[cls] || RECHECK_FIRST.intraday, age = now() - p.at;
  const n = age < first ? 0 : cls === 'scalp' && age < 30 * 60e3 ? 1 + Math.floor((age - first) / 5 / 60e3) : (cls === 'scalp' ? 6 : 1) + Math.floor((age - (cls === 'scalp' ? 30 * 60e3 : first)) / 3.6e6);
  if (n < 1 || (p.recheck && p.recheck.n >= n)) return;
  const g = (price / p.entry - 1) * 100, sup = S.levels?.support, up1h = uptrend1h(price) === true, buyers = info?.buy5m > info?.sell5m;
  const conf0 = p.thesis?.entryConf ?? p.ctx?.conf ?? null, weak = [];
  if (C.score < 50) weak.push('confidence ' + C.score + (conf0 != null ? ' (was ' + conf0 + ' at the buy)' : ''));
  if (!up1h) weak.push('1h trend not up');
  if (sup && price < sup) weak.push('under support');
  if (!buyers) weak.push('more sellers than buyers');
  const verdict = weak.length >= 2 ? 'weakening' : 'still OK';
  const action = verdict === 'still OK' ? 'keep the current plan'
    : p.keepHalfLine ? 'keep-half already locks +' + p.keepHalfLine + '%; keep it'
    : p.stopFloor >= p.entry * BE_FLOOR ? 'stop already locks +' + ((p.stopFloor / p.entry - 1) * 100).toFixed(1) + '% profit; keep it'
    : g > (BE_FLOOR - 1) * 100 ? 'move the stop up to the profit floor (' + BE_LBL + ') so this winner cannot turn into a loss'
    : 'no forced sale; let the normal stop decide';
  p.recheck = {n, at: now(), verdict, why: weak.join(', ') || 'trend, buyers and support still fine', action, pct: +g.toFixed(1), conf: C.score, notesOnly: true};
  log('Re-check #' + n + ' (' + Math.round(age / 60e3) + ' min in; planned hold ' + (p.thesis?.expectedHold || '?') + '): ' + verdict + (weak.length ? ' (' + weak.join(', ') + ')' : '') + '. Recommended: ' + action + '. NOTE ONLY, nothing changed.');
  decide('hold_recheck', p.recheck);
}
async function stepAdd(p, px, info, T) {
  if (!p || p.adopted || S.exitPending || p.forceExit) return;
  p.e0 ??= p.entry; // the first-buy price (step adds never change p.entry)
  const k = p.stepN || 0, lvl = p.e0 * (1 + STEPADD_STEP * (k + 1) / 100);
  if (!(px.coin >= lvl)) return;
  if (S.totalPnl <= -cfg.totalLossLimit || S.day.pnl <= -cfg.dailyLossLimit) return;
  if (rugFlags(info, Math.max(1, (now() - p.at) / 60e3))) return;
  if (live && buyPause()) return;
  { const c0 = p.thesis?.entryConf ?? p.ctx?.conf; if (c0 != null && STEPADD_CONF_GAP >= 0 && !((S.confidence ?? -1) >= c0 - STEPADD_CONF_GAP)) { if (now() - (p.stepConfSaid || 0) > 30 * 60e3) { p.stepConfSaid = now(); log('Step add waits: confidence ' + (S.confidence ?? '?') + ' is more than ' + STEPADD_CONF_GAP + ' points under the buy\'s ' + c0 + '.'); } return; } }
  // a jump past several steps at once counts as one add; the next add waits for the next step above today's price
  const reached = Math.floor((px.coin / p.e0 - 1) * 100 / STEPADD_STEP);
  const cash = await T.balanceUsd(px.sol);
  if (cash < STEPADD_USD) { if (now() - (p.stepSaid || 0) > 30 * 60e3) { p.stepSaid = now(); log('Step add skipped at +' + (reached * STEPADD_STEP) + '%: only ' + usd(cash) + ' free cash (needs ' + usd(STEPADD_USD) + ').'); } return; }
  let spend = STEPADD_USD;
  if (live) { try { spend = reserveCash(spend, cash, 'add').grant; } catch (e) { return; } }
  if (spend < STEPADD_USD * 0.9) { if (live) releaseCash(0); return; }
  p.stepN = reached; // set before the buy so a failure never retries the same step in a loop
  try {
    const limit = px.coin * (1 + (BUY_SLIP() + 1.5) / 100);
    live?.setSwapLabel?.('add', 'step add +' + (reached * STEPADD_STEP) + '%', px.coin);
    let r; try { r = await T.buy(spend, px.coin, info, px.sol, limit); } catch (e) { if (live) releaseCash(e.pending || e.unconfirmed ? 24 * 3.6e6 : 0); throw e; }
    if (live) releaseCash(60e3);
    S.pendingTx = null; initPosTrack(p);
    p.capIn += r.cost; p.cost += r.cost; p.qty += r.qty; // p.entry stays the first-buy price: the main trade's stops don't move
    p.addLog.push({at: now(), cost: r.cost, qty: r.qty, entry: r.entry, sig: r.sig, step: reached * STEPADD_STEP, v: 'stepadd-v1'});
    (p.tranches ||= []).push({qty: r.qty, cost: r.cost, px: r.entry, peak: Math.max(r.entry, px.coin), at: now(), step: reached * STEPADD_STEP});
    p.adds = (p.adds || 0) + 1; p.added = true; S.day.buys++;
    decide('step_add', {step: reached * STEPADD_STEP, cost: r.cost, qty: r.qty, entry: r.entry, sig: r.sig});
    log('STEP ADD to ' + cfg.coinName + ' at +' + (reached * STEPADD_STEP) + '%: ' + usd(r.cost) + ' at ' + mcOrPx(r.entry) + '. This add has its own ' + STEPADD_TRAIL + '% trailing stop; next add at +' + ((reached + 1) * STEPADD_STEP) + '%.');
  } catch (e) { log('Step add skipped: ' + e.message); }
}
async function maybeAdd(p, px, info, C, T) {
  if (p.mom) return; // momentum trades: no adds (no averaging down, one buy)
  // Rules 2026-12-04c (checklist #4): an add raises the position's size, so it uses the size score min(score, scoreOld):
  // demand/climax points can never enable an add or make one bigger.
  C = {...C, score: sizeScore(C.score, C.scoreOld)};
  trackPullback(p, px.coin);
  const maxAdds = p.stage ? 3 : PYR_MAX_ADDS;
  S.addWhy = p.adopted ? 'No adds: taken over from the wallet' : (p.adds || 0) >= maxAdds ? 'No adds: already added ' + maxAdds + ' times' : C.score < ADD_MIN_CONF ? 'No add: confidence ' + C.score + ' (needs ' + ADD_MIN_CONF + '+)' : !p.pb ? 'No add yet: waits for a 3% pullback that holds' : px.coin <= p.pbHi ? 'No add yet: waits for a new high after the pullback' : px.coin < p.entry * 1.05 ? 'No add: trade not +5% yet' : 'Add possible: checking size and market';
  if (p.adopted || (p.adds || 0) >= maxAdds || C.score < ADD_MIN_CONF) return;
  // Owner (Dec 3, 1:32 PM CT, "B yes"): an add needs FRESH evidence, not just a high score. Confidence has to be higher
  // than at the buy (or 90+ if the buy was already 90+), and the trade's own timeframe score (from its saved plan)
  // has to be 60+. The size check below also makes sure a stop right after the add can't lose more than the first buy risked.
  { const c0 = p.thesis?.entryConf ?? p.ctx?.conf ?? null, cls = p.thesis?.cls, tfs = cls && S.tfConf ? S.tfConf[cls] : null;
    // ChatGPT review #7 (owner OK 1:45 PM CT): no "90+ is enough" shortcut. Confidence must be above the buy's (or
    // equal when the buy was already 90+) AND not lower than 15 minutes ago.
    const ct = S.confTrail || [], ago = ct.length >= 4 ? ct[ct.length - 4][1] : null;
    // addwin-v1 (owner Dec 4 10:16 PM CT "Yes do it"): adds to winners no longer need confidence above the buy's.
    if (ADD_NEEDS_CONF_RISE && c0 != null && !(C.score > c0 || (c0 >= 90 && C.score >= c0))) { S.addWhy = 'No add: confidence ' + C.score + ' has not risen since the buy (' + c0 + ')'; return; }
    if (ADD_NEEDS_CONF_RISE && ago != null && C.score < ago) { S.addWhy = 'No add: confidence is falling (' + ago + ' → ' + C.score + ')'; return; }
    if (tfs != null && tfs < 60) { S.addWhy = 'No add: ' + cls + ' score ' + tfs + ' (needs 60+)'; return; } }
  if (!p.pb || px.coin <= p.pbHi) return;                                   // needs a pullback that held, then a new high
  if (px.coin < p.entry * 1.05) return;                                      // and the trade clearly in profit
  if (S.totalPnl <= -cfg.totalLossLimit || S.day.pnl <= -cfg.dailyLossLimit || dailyBuyLimitHit(S.day.lossBuys, true, cfg.maxBuysPerDay)) return;
  if (rugFlags(info, Math.max(1, (now() - p.at) / 60e3))) return;
  if (S.exitPending) return;
  if (live && buyPause()) return; // owner's buy pause also stops adds
  // Owner (Dec 3, 2:19 PM CT): adds follow buys, so a red market no longer blocks an add by itself; it lowers the
  // confidence the add already needs (75+ and rising since the buy).
  const cash = await T.balanceUsd(px.sol);
  const bal = cash; // owner (Dec 3): no $20 cash reserve. balanceUsd already keeps 0.022 SOL back for fees and coin-account rent
  const total = Math.max(cash, (live && now() - (S.walletTotalAt || 0) < 15 * 60e3 ? S.walletTotalUsd : null) || 0, live ? cash + openTradesUsd() : 0); // Dec 3: was cash-only when the wallet read failed
  const n = (p.adds || 0) + 1, base = p.baseCost || p.cost;
  const room = COIN_CAP_ON ? PYR_CAP_USD - Math.max(p.cost, p.qty * px.coin) : Infinity; // nocap-v1: no per-coin max (the add's own risk check below still applies)             // keep this coin at $20 or less (owner, 2:33 PM CT)
  let spend = Math.min(p.stage?.next?.length ? p.stage.max * p.stage.next[0] : base / 2 ** n, room, bal);
  { // worst case if the stop hits right after the add (2% slippage on the way out) must not lose more than the first buy risked
    const first = p.capIn - (p.addLog || []).reduce((a, x) => a + (x.cost || 0), 0), risk = first * Math.min(stopCap(p), p.thesis?.stopDistancePct ?? p.thesis?.expectedDownsidePct ?? stopCap(p)) / 100;
    const q2 = p.qty + spend / px.coin, avg2 = (p.cost + spend) / q2, floor2 = Math.max(p.stopFloor || 0, avg2 * BE_FLOOR, p.pbLow && p.pbLow * 0.98 > avg2 ? p.pbLow * 0.98 : 0);
    // ChatGPT #9/#12 (owner OK 1:45 PM CT): stress the exit at 5% slippage (our worst fills were 5-8%), and the add must
    // keep at least 80% of the profit the stop already protects.
    const worst = floor2 * q2 * 0.95 + (p.outSoFar || 0) - (p.capIn + spend);
    const protNow = (p.stopFloor || 0) * p.qty * 0.95 + (p.outSoFar || 0) - p.capIn;
    if (worst < -risk) { S.addWhy = 'No add: a stop right after it could lose ' + usd(-worst) + ', more than the first buy risked (' + usd(risk) + ')'; return; }
    if (protNow > 0 && worst < protNow * 0.8) { S.addWhy = 'No add: it would cut the protected profit from ' + usd(protNow) + ' to ' + usd(Math.max(0, worst)); return; } }
  if (live && spend >= 3) { try { spend = reserveCash(spend, bal, 'add').grant; } catch (e) { return; } }
  const held = p.pbLow;
  p.pb = false; p.pbLow = null; p.pbHi = null;                               // the next add needs a fresh pullback + new high
  if (spend < 3) { if (live) releaseCash(0); log('Pyramid add skipped: size ' + usd(Math.max(0, spend)) + ' (cap is $20 per coin, $3 minimum)'); return; }
  try {
    const limit = px.coin * (1 + (BUY_SLIP() + 1.5) / 100);
    live?.setSwapLabel?.('add', 'pyramid add ' + n, px.coin);
    let r; try { r = await T.buy(spend, px.coin, info, px.sol, limit); } catch (e) { if (live) releaseCash(e.pending || e.unconfirmed ? 24 * 3.6e6 : 0); throw e; }
    if (live) releaseCash(60e3);
    S.pendingTx = null; initPosTrack(p);
    p.capIn += r.cost; p.addLog.push({at: now(), cost: r.cost, qty: r.qty, entry: r.entry, sig: r.sig, conf: C.score, tf: S.tfConf ? {best: S.tfConf.best, scalp: S.tfConf.scalp, intraday: S.tfConf.intraday, day: S.tfConf.day, swing: S.tfConf.swing} : null, peakBefore: p.peak, stopBefore: p.stopFloor ?? null});
    decide('add', {n, cost: r.cost, sig: r.sig});
    p.baseCost = base; p.adds = n; p.added = true; if (p.stage?.next?.length) p.stage.next.shift();
    p.cost += r.cost; p.qty += r.qty; p.entry = p.cost / p.qty;
    p.minStop = Math.max(p.minStop || 0, p.entry * BE_FLOOR, held && held * 0.98 > p.entry ? held * 0.98 : 0);
    if (p.bounce) p.bounce.stop = Math.max(p.bounce.stop, p.minStop);
    S.day.buys++;
    log('PYRAMID ADD ' + n + ' to ' + cfg.coinName + ': ' + usd(r.cost) + ' more at ' + mcOrPx(r.entry) + ' (pullback held at ' + mcOrPx(held) + ', then a new high; confidence ' + C.score + '/100). Average now ' + mcOrPx(p.entry) + ', position ' + usd(p.qty * px.coin) + '. Stop raised to ' + mcOrPx(p.minStop) + ' (break-even or better).');
  } catch (e) { log('Pyramid add skipped: ' + e.message); }
}

async function equity() {
  if (!live) return S.cash + (S.pos ? S.pos.qty * (S.price || S.pos.entry) : 0);
  S.walletUsd = (await live.balanceUsd(S.solPrice)) + (cfg.solReserve + 0.002) * S.solPrice; // all SOL in the shared bot wallet
  S.walletAt = now();
  if ((!S.walletTotalAt || now() - S.walletTotalAt > (process.env.STATE_ROOT ? 60 * 60e3 : 60e3)) && now() - (S.walletTotalTry || 0) > (process.env.STATE_ROOT ? 10 * 60e3 : 0)) { S.walletTotalTry = now(); try { S.walletTotalUsd = await live.walletTotal(S.solPrice); S.walletTotalAt = now(); } catch (e) {} } // Dec 3: a failed read waits 10 min (was retried every step, flooding the public Solana servers)
  return S.walletUsd + (S.pos ? S.pos.qty * S.price : 0);
}
let bakAt = 0;
const save = () => { S.updated = now(); S.cfg = cfg; const t = JSON.stringify(S);
  if (now() - bakAt > 60e3) { bakAt = now(); try { fs.copyFileSync(STATE_FILE, STATE_FILE + '.bak'); } catch (e) {} } // last good copy, once a minute
  fs.writeFileSync(STATE_FILE + '.tmp', t); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); };
if (loadNote) { S.alert = loadNote; }
// MB-50: this thread's event-loop delay, busy share and GC time, once a minute (read by the server for memory.json)
{ const pm = perfMeter(); setInterval(() => { try { PRIO.postMessage({type: 'perf', file: STATE_FILE, ...pm.read()}); } catch (e) {} }, 60e3).unref?.(); }

live = await setupLive().catch(e => { log('LIVE setup refused: ' + e.message); S.lastError = e.message; return null; });
if (live && S.mode !== 'live') { // first live run: start a clean record so paper results don't mix in
  const keep = {log: S.log, liveHistory: S.liveHistory, lastWinExit: S.lastWinExit, needRecover: S.needRecover, lastStopPrice: S.lastStopPrice ?? S.liveHistory?.closed?.[0]?.exit};
  S = fresh(); Object.assign(S, keep); S.mode = 'live';
  if (S.liveHistory) { S.totalPnl = S.liveHistory.totalPnl || 0; S.closed = S.liveHistory.closed || []; S.liveHistory = null; } // continue the real record
  log('LIVE trading switched on with bot wallet ' + live.addr);
}
if (!live && S.mode === 'live' && cfg.paperOnly && !S.pos) { // moved off real money: keep the real record, restart on fake money
  const hist = {totalPnl: S.totalPnl, closed: S.closed, endedAt: now()}; const keepLog = S.log; S = fresh(); S.log = keepLog; S.liveHistory = hist;
  log('Moved to fake money. Real-money record kept: ' + sgn(hist.totalPnl) + ' over ' + hist.closed.length + ' trades.');
}
if (!live && S.mode === 'live') { log('Live trading is off now. Not trading (paper results were reset when live started).'); }
S.wallet = live?.addr || null;
S.blocked = null;
let walletCheckAt = 0;
async function walletCheck() {
  walletCheckAt = now(); S.blocked = null;
  if (!live || S.pos) return;
  try {
    const t = (await live.tokFromFeed()) || await live.tokBal();
    if (t.ui > 0) log('The wallet holds some ' + cfg.coinName + ' with no trade recorded; it will be picked up and managed.');
  } catch (e) { log('Couldn\'t check the bot wallet for leftover coins (' + e.message.slice(0, 60) + '). Carrying on; the regular check picks them up.'); }
}
// Dec 3: a failed start-up wallet read no longer blocks the bot (it only looks for leftover coins, which the normal
// 2-minute adopt check also does). Bots also start a few seconds apart so they don't all hit Solana at once.
try { fixTerminus(); } catch (e) {}
// Dec 3 review fix: removed the startup "entry correction". It rebuilt the coin amount from a wrong cost (qty = cost / entry),
// which cut USELESS's record from 179 to 107 coins, so the stop-loss sold only part and left 71.86 coins unmanaged.
if (process.env.STATE_ROOT) await sleep(Math.random() * 20e3);
await walletCheck();

await seedHistory();
S.runs = (S.runs || 0) + 1;
const end = RUN_SECONDS > 0 ? now() + RUN_SECONDS * 1000 : Infinity;
// Adaptive protective monitoring (owner OK, Dec 3 7:51 PM CT). Between normal 5-s checks, a trade with its profit lock
// armed, its stop at/above entry, or the price within 4% of its stop is checked every 1.5 s through the shared feed
// (which then reads DexScreener every 1.5 s for that coin). If the price is at/under the stop, the bot wakes at once
// and runs its normal step (same sell rules, fresh Jupiter quote). A DexScreener-only reading must be seen twice in a
// row first, so one odd tick can't sell. Nothing here changes a stop or a sell rule; it only looks more often.
async function guardSleep(ms) {
  const end = now() + ms, p0 = S.pos;
  const isHot = () => { const p = S.pos; return !!(p && p.stopFloor && S.price && (p.locked || p.stopFloor >= p.entry || S.price <= p.stopFloor * 1.04)); };
  if (!process.env.PRICE_FEED || !isHot()) return sleep(ms);
  const G = S.guard ||= {checks: 0, wakes: 0, since: now()}; let below = 0;
  while (now() < end) {
    await sleep(Math.min(1500, end - now()));
    if (!S.pos || S.pos !== p0) return;
    try {
      const j = await getJSON(process.env.PRICE_FEED + '?hot=1&ids=' + MINT), q = j?.[MINT], px = num(q?.usdPrice); G.checks++;
      if (px && px <= S.pos.stopFloor) { if (++below >= 2 || q.src === 'jupiter') { G.wakes++; G.last = {at: now(), px, stop: S.pos.stopFloor, src: q.src}; return; } }
      else below = 0;
    } catch (e) {}
  }
}
while (now() < end) {
  const t0 = now();
  try {
    // Owner (Dec 3): the automatic cash-out feature was removed completely. A "withdrawTo" setting does nothing.
    if (S.mode === 'live' && !live) S.waiting = 'Live is switched off';
    else if (S.blocked) { S.waiting = S.blocked; if (/^Couldn't read/.test(S.blocked) && now() - walletCheckAt > 60e3) await walletCheck(); }
    else await step();
    S.lastError = null;
    // Readiness check (dry run, never signed): holding = can it SELL right now (every 10 min); not holding = can it BUY (every ~2 h).
    if (live && S.ready && S.ready.kind !== (S.pos ? 'sell' : 'buy') && S.readyNext - now() > 60e3) S.readyNext = now() + 30e3; // just bought/sold: check the other side soon (was up to 2.5 h late)
    if (live && S.readyNext == null) S.readyNext = now() + (S.pos ? 30e3 : 60e3 + Math.random() * 9 * 60e3); // spread the first checks out
    if (live && !S.pendingTx && !S.exitPending && !exitBusy() && S.solPrice && now() >= S.readyNext) {
      const kind = S.pos ? 'sell' : 'buy'; S.readyNext = now() + (S.pos ? 10 * 60e3 : 120 * 60e3 + Math.random() * 30 * 60e3); // buy checks are spread out: Jupiter's swap builder rate-limits
      const r = await live.dryRun(kind, S.solPrice); const was = S.ready; S.ready = r;
      (S.readyLog ||= []).unshift({at: r.at, kind, ok: r.ok, stage: r.stage, why: r.why || null}); S.readyLog = S.readyLog.slice(0, 20);
      if (!was || was.ok !== r.ok || was.kind !== r.kind) log('Readiness check (' + kind + ', dry run, nothing signed): ' + (r.ok ? 'READY. Quote, swap build, safety check, test run and trading lock all passed' + (r.quoteUsd ? ' (would get ' + usd(r.quoteUsd) + ')' : '') : 'NOT ready at step "' + r.stage + '": ' + r.why));
      decide('readiness', {kind, ok: r.ok, stage: r.stage, why: r.why || null});
    }
  } catch (e) { S.lastError = e.message; log('Check failed: ' + e.message); }
  S.tick++;
  try { const q = await equity(); if (Number.isFinite(q)) S.equity = q; } catch (e) {}
  if (Number.isFinite(S.equity)) { S.curve.push([now(), +S.equity.toFixed(4)]); if (S.curve.length > 1500) S.curve = S.curve.filter((_, i) => i % 2 === 0); } // MB-50: display-only equity curve, was up to 4000 points per bot
  save();
  const wait = TICK_MS - (now() - t0);
  if (now() + wait >= end) break;
  await guardSleep(Math.max(0, wait));
}
save();
console.log('Mode', S.mode, 'equity', S.equity?.toFixed(2), 'total P&L', S.totalPnl.toFixed(2), 'trades', S.closed.length, 'now:', S.waiting);
