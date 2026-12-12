// Always-on server (Render): runs every live bot without the 5-minute GitHub Actions restarts.
//  - one bot/steady.mjs process per coin (manual configs in bot/*-config.json + auto-added coins), restarted if it stops
//  - one shared Jupiter price feed (every 3 s) for all coins
//  - pulls main every minute: new coins and config changes restart that coin's bot
//  - saves every coin's results to its GitHub data branch every 60 s, so the dashboard keeps working
//  - runs the auto-adder (bot/auto.mjs) every 5 minutes
// Secrets come only from environment variables: BOT_PRIVATE_KEY (the bot wallet passphrase), GH_TOKEN (push access), RPC_URL.
import fs from 'node:fs';
import zlib from 'node:zlib';
import http from 'node:http';
import {spawn, execFileSync} from 'node:child_process';
import {createClient} from 'redis';
import {Worker, BroadcastChannel} from 'node:worker_threads';
import {poolOf, loadLines, linesFrom, levelsAt} from './levels.mjs';
import * as RES from './resource.mjs';
import {claim, applyClaims, fenceCheck as fenceCheckX} from './fence.mjs';
import {perfMeter} from './perfmeter.mjs';
import {cmSave, cmExtract} from './coinmem.mjs';
import * as POOLX from './pool.mjs';
import {CMP_EVERY, cmpNew, cmpStep, cmpCompact, demandSnap} from './xs.mjs';
import {fomoStep, FOMO_VERSION, FP2, FP2B, FP2C, FOMO2_LISTS, rankFomo2} from './fomo.mjs';
import {discoveryScore, rotate, HOT_SCORE, band, repeatStats, onePerMint, FUNNEL_VERSION, P as FUNNEL_P, trendScore} from './funnel.mjs';
const TREND_ON = process.env.TREND_RANK !== 'off'; // trendrank-v1 off switch
let BTC24 = null; // real Bitcoin's 24h change (cbBTC on Solana via Jupiter), for BTC-themed coins in trendrank-v1
async function btcSync() { try { const r = await jupFetch('/tokens/v2/search?query=cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', 9, 'btc trend'); if (r.ok) { const t = (await r.json())[0]; if (Number.isFinite(t?.stats24h?.priceChange)) BTC24 = t.stats24h.priceChange; } } catch (e) {} }
setTimeout(btcSync, 90e3); setInterval(btcSync, 10 * 60e3);

const PORT = Number(process.env.PORT || 10000);
const REPO = 'claytonscoot/Memebot';
const ROOT = process.env.WORK_DIR || '/tmp/memebot';
const JUP = 'https://lite-api.jup.ag', SOL = 'So11111111111111111111111111111111111111112';
const PUSH = process.env.PUSH_STATE === 'on';
const TICK_MS = process.env.TICK_MS || '5000';
const LIVE = /^on$/i.test(process.env.LIVE_TRADING || '');
const ME = Math.random().toString(36).slice(2);
const now = () => Date.now();
// Review (Dec 3, request priority): while any bot is selling, the server's background jobs (wallet audit, wallet
// snapshot, empty-account cleanup, auto-adder, bounce watch) wait, so the sell gets the request budget first.
const PRIO = new BroadcastChannel('memebot-priority'); PRIO.unref?.();
const exitsNow = new Map();
const PERF = new Map(); // bot state file -> its last perf reading (event loop, GC), MB-50
PRIO.onmessage = e => { const m = e.data || {}; if (m.type === 'exit') exitsNow.set(m.id, m.until); else if (m.type === 'exitDone') exitsNow.delete(m.id); else if (m.type === 'perf' && m.file) PERF.set(m.file, m); };
const exitBusy = () => { const t = Date.now(); for (const [k, u] of exitsNow) if (u < t) exitsNow.delete(k); return exitsNow.size > 0; };
const logs = [];
// Review A (Dec 3): secrets never reach the logs, whatever a library error message contains.
const SECRETS = () => [process.env.GH_TOKEN, process.env.BOT_PRIVATE_KEY, process.env.KV_URL, process.env.RPC_URL, process.env.HELIUS_URL, (() => { try { return unlockedKey; } catch (e) { return null; } })()].filter(x => x && x.length >= 8);
const redact = m => { let t = String(m); for (const x of SECRETS()) t = t.split(x).join('[hidden]'); return t.replace(/x-access-token:[^@\s]+@/g, 'x-access-token:[hidden]@').replace(/(api[-_]?key=)[^&\s]+/gi, '$1[hidden]'); };
const say = m => { m = redact(m); const l = new Date().toISOString().slice(11, 19) + ' ' + m; console.log(l); logs.unshift(l); logs.length = Math.min(logs.length, 300); };
const git = (args, cwd = ROOT) => execFileSync('git', args, {cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60e3}).toString().trim();
const remote = () => process.env.GH_TOKEN ? `https://x-access-token:${process.env.GH_TOKEN}@github.com/${REPO}.git` : `https://github.com/${REPO}.git`;

// ---- code + data branches ----
function setup() {
  if (!fs.existsSync(ROOT + '/.git')) { git(['clone', '-q', '--depth', '1', remote(), ROOT], '/tmp'); }
  // Review default (Dec 3): run exactly the code Render deployed (so a rollback in Render really rolls the bots back),
  // instead of whatever is newest on main. Code and rule changes now arrive only through a deploy.
  const sha = process.env.RENDER_GIT_COMMIT;
  if (sha) { try { git(['fetch', '-q', '--depth', '1', 'origin', sha]); git(['reset', '-q', '--hard', sha]); say('Running deployed code ' + sha.slice(0, 7)); } catch (e) { say('Could not pin the deployed code (' + String(e.stderr || e.message).slice(0, 120) + '); using main'); } }
  git(['config', 'user.name', 'render-bots']); git(['config', 'user.email', 'render-bots@users.noreply.github.com']);
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--silent'], {cwd: ROOT, stdio: 'ignore'});
}
function branchDir(branch) {
  const d = `${ROOT}/.data/${branch}`;
  if (!fs.existsSync(d)) {
    fs.mkdirSync(`${ROOT}/.data`, {recursive: true});
    try { git(['fetch', '-q', '--depth', '1', 'origin', `${branch}:refs/remotes/origin/${branch}`]); git(['worktree', 'add', '-q', '-B', branch, d, `origin/${branch}`]); }
    catch (e) { try { git(['worktree', 'add', '-q', '--orphan', '-b', branch, d]); } catch (e2) { fs.mkdirSync(d, {recursive: true}); } } // older git has no --orphan: a plain folder is enough
  }
  return d;
}
// minmc-v1 (owner, Dec 4 6:39 PM CT: "get rid of the coin bots less than 1 million ... the ones on the watch list"):
// auto-added and bounce watch-list coins under $1M market cap get no bot while they hold nothing. The owner's own bots
// were spared at first; since 6:45 PM CT (owner: "No get rid of them if they are under 1m") they follow the same rule. Market cap = the bot's last reading, else the screener's. Unknown = kept.
const MINMC_USD = Number(process.env.MINMC_USD || 5e5), MINMC_SAID = {}; // mc500-v1 (owner Dec 9 7:47 AM CT): was $1M
const LOSS_OUT = process.env.LOSS_OUT !== 'off';
// ban-v1 (owner Dec 9 8:36 AM CT): coins in bot/banned.json never get a hunt bot (an idle one is removed).
// read lazily: ROOT (the repo clone) is created at startup AFTER this line runs, so a read here always found nothing (the
// server-side ban never worked; only the bots' own buy check did)
let BAN_CACHE = null; const BAN_LIST = {some: f => { if (!BAN_CACHE || now() - BAN_CACHE.at > 60e3) { let L = BAN_CACHE?.L || []; try { L = JSON.parse(fs.readFileSync(ROOT + '/bot/banned.json', 'utf8')); } catch (e) {} BAN_CACHE = {at: now(), L}; } return BAN_CACHE.L.some(f); }};
// ban-until (owner Dec 10 2:04 PM CT "swap the coins out" about NIO): an entry with `until` only applies until that time
const BANNED = {has: m => BAN_LIST.some(b => b.mint === m && (!b.until || Date.parse(b.until) > now()))};
// dip-v1 (owner Dec 9 4:45 AM CT, sub-$1M coins only): up to DIP_SLOTS of the MAX_BOUNCE hunt slots hold safe screener coins
// worth $250K-$1M for the dip rule (they can't buy any other way). The rest of the hunt is unchanged ($1M+). Env DIP=off.
const DIP_ON = process.env.DIP !== 'off', DIP_SLOTS = Number(process.env.DIP_SLOTS || 8), DIP_MIN_MC = Number(process.env.DIP_MIN_MC || 250e3);
// Market cap from what we already have: the bot's own reading, the shared Jupiter info feed, the watch-list info read, the screener.
const listMc = {};
function mcOf(mint, st = null) {
  const sr = (SCR?.coins || []).find(r => r.mint === mint), inf = infos[mint] || listMc[mint];
  // mcfresh (Dec 10): a bot file not updated for 30+ min holds an old size (TWO: last night's $497K blocked it at $1.23M today)
  if (st && !(now() - (st.updated || 0) < 30 * 60e3)) st = null;
  const v = st?.info?.mcap ?? (st?.price && st?.info?.supply ? st.price * st.info.supply : null) ?? inf?.mcap ?? inf?.fdv ?? sr?.mcap ?? null;
  return Number.isFinite(+v) && +v > 0 ? +v : null;
}
function smallIdle(dir, key, mint) {
  let st = {}; try { st = JSON.parse(fs.readFileSync(`${dir}/${key}.json`, 'utf8')); } catch (e) {}
  if (st.pos || st.pendingTx || st.exitPending || st.waiting === 'Buying') return false;
  const sr = (SCR?.coins || []).find(r => r.mint === mint), stF = now() - (st.updated || 0) < 30 * 60e3 ? st : {}, mc = stF.info?.mcap ?? (stF.price && stF.info?.supply ? stF.price * stF.info.supply : null) ?? (sr?.mcap || null); // mcfresh: ignore an old file's size
  if (!(Number.isFinite(mc) && mc > 0 && mc < MINMC_USD)) return false;
  if (DIP_ON && st.cfg?.dip && mc >= DIP_MIN_MC) return false; // dip-v1 slot
  if (now() - (MINMC_SAID[key] || 0) > 60 * 60e3) { MINMC_SAID[key] = now(); say(`[minmc] ${st.cfg?.coinName || key}: market cap $${Math.round(mc / 1000)}K is under $1M, so no bot (watch list rule)`); }
  return true;
}
// The coins to run: manual bots (bot/<name>-config.json with a contract) + auto-added ones (auto-data/<key>-config.json)
function coinList() {
  const out = [];
  for (const f of fs.readdirSync(ROOT + '/bot').filter(f => f.endsWith('-config.json') && f !== 'jimmy-config.json')) {
    const name = f.replace('-config.json', '');
    try { const c = JSON.parse(fs.readFileSync(`${ROOT}/bot/${f}`, 'utf8')); if (c.contract && !c.paperOnly) { if (started && smallIdle(branchDir(`${name}-data`), name, c.contract)) continue; out.push({id: name, cfg: `${ROOT}/bot/${f}`, branch: `${name}-data`, file: `${name}.json`}); } } catch (e) {}
  }
  const ad = branchDir('auto-data');
  // Dec 3 review fix (TERMINUS kept running after removal): the auto-adder deletes a removed coin's config file, but the
  // saved copy in memory (Key Value) brought it back on every restart. A config whose coin is no longer on the auto list
  // and holds no trade is now deleted in both places, so the bot stays stopped.
  let autoMints = null; try { autoMints = new Set(JSON.parse(fs.readFileSync(`${ad}/coins.json`, 'utf8')).map(x => x.mint)); } catch (e) {}
  for (const f of fs.readdirSync(ad).filter(f => f.endsWith('-config.json'))) {
    const key = f.replace('-config.json', '');
    if (autoMints && started) {
      let mint = null, st = {}; try { mint = JSON.parse(fs.readFileSync(`${ad}/${f}`, 'utf8')).contract; } catch (e) {}
      try { st = JSON.parse(fs.readFileSync(`${ad}/${key}.json`, 'utf8')); } catch (e) {}
      if (mint && !autoMints.has(mint) && !st.pos) {
        try { fs.unlinkSync(`${ad}/${f}`); } catch (e) {}
        if (kv) (kv.del('f:auto-data/' + f).catch(() => {}), kv.del('z:auto-data/' + f).catch(() => {}) /* kvz-del: the compressed copy too, or the bot comes back on restart */); delete cache['auto-data/' + f];
        say(`[auto] ${key}: removed from the auto list, so its bot is stopped for good`);
        continue;
      }
    }
    { let m = null; try { m = JSON.parse(fs.readFileSync(`${ad}/${f}`, 'utf8')).contract; } catch (e) {} if (started && smallIdle(ad, key, m)) continue;
      if (m && BANNED.has(m)) { let st2 = {}; try { st2 = JSON.parse(fs.readFileSync(`${ad}/${key}.json`, 'utf8')); } catch (e) {} if (!st2.pos) continue; } } // ban-until: an idle banned screener bot is not run (config kept)
    out.push({id: 'auto-' + key, cfg: `${ad}/${f}`, branch: 'auto-data', file: `${key}.json`});
  }
  const bd = branchDir('bounce-data'); if (started) poolLoad(); // after the memory-store restore
  // coinmem-v1 (owner Dec 9 1:37 PM CT "get rid of the duplicate and check others"): a hunt-list bot whose coin already has
  // an owner bot or an auto bot is a duplicate. If it holds nothing, its loss memory goes into the coin's shared memory
  // (coin-mem/<mint>.json) and its config is removed for good (its state file is kept). Parked bots are checked too.
  if (started && process.env.COIN_MEM !== 'off') {
    const others = new Set(out.map(x => { try { return JSON.parse(fs.readFileSync(x.cfg, 'utf8')).contract; } catch (e) { return null; } }).filter(Boolean));
    for (const f of fs.readdirSync(bd).filter(f => f.endsWith('-config.json'))) {
      const key = f.replace('-config.json', ''); let mint = null, st = {}; try { mint = JSON.parse(fs.readFileSync(`${bd}/${f}`, 'utf8')).contract; } catch (e) {}
      if (!mint || !others.has(mint)) continue;
      try { st = JSON.parse(fs.readFileSync(`${bd}/${key}.json`, 'utf8')); } catch (e) {}
      if (st.pos || st.pendingTx || st.exitPending || st.waiting === 'Buying' || bots.get('bounce-' + key)?.proc) continue;
      try { cmSave(`${ROOT}/.data`, mint, cmExtract(st, `bounce-data/${key}.json`)); } catch (e) { say(`[dedupe] ${key}: shared memory save failed (${e.message}), kept`); continue; }
      try { fs.unlinkSync(`${bd}/${f}`); } catch (e) {} if (kv) (kv.del('f:bounce-data/' + f).catch(() => {}), kv.del('z:bounce-data/' + f).catch(() => {})); delete cache['bounce-data/' + f];
      if (POOL.parked?.[key]) delete POOL.parked[key];
      say(`[dedupe] ${st.coin || st.cfg?.coinName || key}: duplicate hunt-list bot removed (another bot already trades this coin); its loss memory is now shared with that bot`);
    }
  }
  for (const f of fs.readdirSync(bd).filter(f => f.endsWith('-config.json'))) {
    const key = f.replace('-config.json', '');
    if (POOL.parked[key]) { // parked in the shared pool: no thread, unless it somehow holds a trade or has a transaction open
      let st = {}; try { st = JSON.parse(fs.readFileSync(`${bd}/${key}.json`, 'utf8')); } catch (e) {}
      let rv = null; try { rv = JSON.parse(fs.readFileSync(`${ROOT}/.data/cash-reservations.json`, 'utf8'))[`${bd}/${key}.json`]; } catch (e) {}
      if (!st.pos && !st.pendingTx && !st.exitPending && st.waiting !== 'Buying' && !(rv && rv.until > now())) continue;
      delete POOL.parked[key]; say(`[pool] ${key}: unparked because it holds a trade or has a transaction open`);
    }
    if (started) { let m = null; try { m = JSON.parse(fs.readFileSync(`${bd}/${f}`, 'utf8')).contract; } catch (e) {} if (smallIdle(bd, key, m)) continue; }
    out.push({id: 'bounce-' + key, cfg: `${bd}/${f}`, branch: 'bounce-data', file: `${key}.json`});
  }
  { const dd = branchDir('dbo-data'); // dbo-live-v1: one bot per daily-breakout signal (see dboSync)
    for (const f of fs.readdirSync(dd).filter(f => f.endsWith('-config.json'))) { const key = f.replace('-config.json', ''); out.push({id: 'dbo-' + key, cfg: `${dd}/${f}`, branch: 'dbo-data', file: `${key}.json`}); } }
  // One purchase path per coin (bot/funnel.mjs onePerMint): a contract named by two configs runs ONE bot.
  for (const x of out) { try { x.mint = JSON.parse(fs.readFileSync(x.cfg, 'utf8')).contract; } catch (e) {} }
  const seen = new Map(); for (const x of out) if (x.mint) seen.set(x.mint, (seen.get(x.mint) || 0) + 1);
  if ([...seen.values()].some(n => n > 1)) {
    for (const x of out) if (seen.get(x.mint) > 1) { try { const s = JSON.parse(fs.readFileSync(`${branchDir(x.branch)}/${x.file}`, 'utf8')); x.holding = !!(s.pos || s.pendingTx || s.exitPending || s.waiting === 'Buying'); } catch (e) {} } // pool v2: a bot with money in motion (open trade, unresolved transaction, sell in progress, buying) keeps ownership
    const r = onePerMint(out); OWN.dropped = r.dropped; OWN.conflicts = r.conflicts; setOwners(r.keep, r.conflicts);
    if (r.dropped.length && now() - (OWN.saidAt || 0) > 30 * 60e3) { OWN.saidAt = now(); say(`[owner] one bot per coin: not running ${r.dropped.join(', ')} (another bot already trades that contract)`); }
    if (r.conflicts.length) say(`[owner] WARNING two bots hold the same coin: ${JSON.stringify(r.conflicts)}`);
    return r.keep;
  }
  OWN.dropped = []; OWN.conflicts = []; setOwners(out, []);
  return out;
}
const OWN = {dropped: [], conflicts: []};
const UPDH_ON = process.env.UPDH !== 'off'; // updh-v1 (owner Dec 9 2:05-2:06 PM CT)
// Ownership fencing (ChatGPT 11:09 PM #17-18): one bot id may trade each contract. When two bots hold the same coin, the
// first in onePerMint order is the ONE seller (it sells the real wallet balance, which covers both records); the other's
// sends are refused and the conflict is reported. Checked by the bot right before signing (/own) and before a buy reserves cash.
const OWNERS = new Map(); // mint -> bot id
function setOwners(list, conflicts) { OWNERS.clear(); for (const x of list) if (x.mint && !OWNERS.has(x.mint)) OWNERS.set(x.mint, x.id); for (const c of conflicts) OWNERS.set(c.mint, c.ids[0]);
  const held = applyClaims(OWNERS, CLAIMS, bots, now()); if (held.length) say(`[owner] ownership change held: a send is in flight for ${held.map(h => h.id).join(', ')}`); }
const POOL_BOOT = Date.now(); // process start: pool parking needs a full minimum run in THIS process (MB-63)
const CLAIMS = new Map(); // mint -> {id, gen, until}: a send in flight (bot/fence.mjs claim)
const fenceCheck = (id, gen, mint) => fenceCheckX(bots, OWNERS, id, gen, mint);

// ---- bounce watch list (owner, Dec 2: "more tickers"). bot/bounce-coins.json holds rug-checked coins. The server watches
// all of them cheaply (price + chart lines) and only runs a full bot for the ones sitting near a support line, because
// each running bot takes memory. A bot is retired again once it holds nothing and the price has moved well away. ----
const MAX_BOUNCE = +(process.env.MAX_BOUNCE ?? 0); // memory: 9 bots + 2 bounce bots ran out of the 512MB plan (crashed 23:30, 23:40)
const watch = {}; // mint -> {lines, at, pool, farSince}
const NEVER_MINTS = new Set(['3L2oWkSGAiA7pG52cHw1aFfuGSxoiHRRfuSsEr1Vpump']); // known copycat: never traded
let SCR = null; // latest screener list (read every 5 min in marketHistory)
const FUNNEL = {at: 0, scores: {}, events: [], qualified: 0, scored: 0};
// Rotation history that survives restarts (ChatGPT 11:09 PM #24): audit-data/rotation-history.json (kept in KV), last 24 h,
// at most 400 events: promotions, demotions, pool park/wake and recall probes, with the reason and memory level.
const histFile = () => `${branchDir('audit-data')}/rotation-history.json`;
let rotHistLoaded = false;
const rotHistLoad = () => { if (rotHistLoaded || !started) return; rotHistLoaded = true; try { FUNNEL.events = (JSON.parse(fs.readFileSync(histFile(), 'utf8')).events || []).concat(FUNNEL.events); } catch (e) {} };
function rotEvent(ev) {
  rotHistLoad();
  FUNNEL.events.unshift({at: now(), level: MEM.level, mib: Math.round(rssMiB()), ...ev});
  FUNNEL.events = FUNNEL.events.filter(e => now() - e.at < 864e5).slice(0, 400);
  try { fs.writeFileSync(histFile(), JSON.stringify({v: 1, events: FUNNEL.events})); } catch (e) {}
}
// Shared idle-watch pool (bot/pool.mjs): parked rotating bots keep their config and state file but run no thread.
const POOL = {loaded: false, parked: {}, probes: [], wakes: [], lastProbeAt: 0, wokeAt: {}, lowSince: {}};
const poolFile = () => `${branchDir('bounce-data')}/pool.json`;
function poolLoad() { if (POOL.loaded) return; POOL.loaded = true; try { Object.assign(POOL, JSON.parse(fs.readFileSync(poolFile(), 'utf8')), {loaded: true}); } catch (e) {} }
function poolSave() { try { const {loaded, ...rest} = POOL; fs.writeFileSync(poolFile(), JSON.stringify(rest)); } catch (e) {} }
let watchLoaded = false;

async function bounceWatch() {
  if (!started) return;
  let list; try { list = JSON.parse(fs.readFileSync(`${ROOT}/bot/bounce-coins.json`, 'utf8')); } catch (e) { return; }
  // Funnel L2 (owner, Dec 3): the rug-checked bounce list PLUS every screener coin that passes every safety check
  // (never loosened to fill a quota). Known copycats never.
  const scrRow = {}; for (const r of SCR?.coins || []) scrRow[r.mint] = r;
  { const have = new Set(list.map(c => c.mint)); for (const r of SCR?.coins || []) if (r.safe && !have.has(r.mint) && !NEVER_MINTS.has(r.mint)) { list.push({mint: r.mint, symbol: r.symbol, src: 'screener'}); have.add(r.mint); } }
  list = list.filter(c => !NEVER_MINTS.has(c.mint));
  const dir = branchDir('bounce-data'), running = new Set([...bots.values()].map(b => { try { return JSON.parse(b.cfgText).contract; } catch (e) { return null; } }));
  { const ad = branchDir('auto-data'); for (const f of fs.readdirSync(ad).filter(f => f.endsWith('-config.json'))) { try { running.add(JSON.parse(fs.readFileSync(`${ad}/${f}`, 'utf8')).contract); } catch (e) {} } } // coinmem-v1: never promote a coin that has an auto bot
  let fetches = 0, changed = false;
  if (now() - (listMc._at || 0) > 10 * 60e3) { listMc._at = now(); // watch-list market caps (minmc-slots), 50 per call
    const need = list.map(c => c.mint).filter(m => !infos[m]);
    for (let i = 0; i < need.length; i += 50) { try { const r = await jupFetch(`/tokens/v2/search?query=${need.slice(i, i + 50).join(',')}`, 5, 'watch-list info'); if (r.ok) for (const t of await r.json()) { const id = t.id || t.address; if (id) listMc[id] = {mcap: t.mcap, fdv: t.fdv}; } } catch (e) {} }
  }
  const wp = {}; // watch-list prices, once a minute (kept out of the 3-second feed to avoid rate limits)
  for (let i = 0; i < list.length; i += 50) {
    try { const r = await jupFetch(`/price/v3?ids=${list.slice(i, i + 50).map(c => c.mint).join(',')}`, 8, 'bounce prices'); if (r.ok) Object.assign(wp, await r.json()); } catch (e) {}
  }
  // Chart lines survive restarts (saved next to the bounce bots, so they're also kept in memory/KV). Coins with no lines
  // yet go first; a failed download (usually "too many requests") is retried in 5 min instead of 20.
  const linesFile = `${dir}/watch-lines.json`;
  if (!watchLoaded) { watchLoaded = true; try { for (const [m, v] of Object.entries(JSON.parse(fs.readFileSync(linesFile, 'utf8')))) watch[m] = {...v, farSince: 0}; } catch (e) {} }
  const order = [...list].sort((x, y) => (watch[x.mint]?.lines ? 1 : 0) - (watch[y.mint]?.lines ? 1 : 0));
  for (const c of order) {
    const w = watch[c.mint] ||= {pool: c.pool || null, at: 0};
    // Shared candle feed (Dec 3): the watch list no longer downloads its own charts; it asks the feed (low priority),
    // so a coin's candles are downloaded once for both the watch list and its bot.
    cfWant(c.mint, w.pool || c.pool || null, 7);
    const cf = CF[c.mint];
    if (cf?.pool) w.pool = cf.pool;
    if (cf?.h1?.rows?.length && cf?.d1?.rows?.length && cf.h1.at > (w.at || 0)) {
      w.at = cf.h1.at; w.lines = linesFrom(cf.h1.rows, cf.d1.rows);
      const out = {}; for (const [m, v] of Object.entries(watch)) if (v.lines) out[m] = {pool: v.pool, at: v.at, lines: v.lines}; fs.writeFileSync(linesFile, JSON.stringify(out));
    }
  }
  // ---- Discovery funnel + rotation (owner, Dec 3 9:17 PM CT; bot/funnel.mjs). Replaces "start a bot when 0-5% above
  // support / retire when far from support / swap under 40 confidence". Every qualified coin gets a centralized discovery
  // score (no bot needed); the best ones get a bot, with hysteresis so 1-2 point changes never cause churn. A bot holding a
  // trade (or buying) is never stopped, and a stopped bot's state file is KEPT, so its per-coin learning (loss reviews,
  // tuned bars, re-entry memory) is back the moment the coin is promoted again.
  const memFile = `${dir}/funnel-mem.json`; let fmem = {}; try { fmem = JSON.parse(fs.readFileSync(memFile, 'utf8')); } catch (e) {}
  const scoreOf = (mint, sym) => {
    const w = watch[mint], cf = CF[mint], p = (prices[mint] || wp[mint])?.usdPrice, sr = scrRow[mint];
    const h1 = cf?.h1?.rows || [], t = now();
    const closeAt = ms => { let r = null; for (const x of h1) if (x.t + 3.6e6 <= t - ms) r = x; return r?.c; };
    const c1 = closeAt(45 * 60e3), c24 = closeAt(23.5 * 3.6e6); // closes about 1 h and 24 h ago
    const ch1h = p && c1 ? (p / c1 - 1) * 100 : sr?.ch1h ?? null, ch24h = p && c24 ? (p / c24 - 1) * 100 : sr?.ch24h ?? null;
    const d = discoveryScore({price: p, levels: w?.lines && p ? levelsAt(w.lines, p) : null, h1, ch1h, ch24h, liq: sr?.liq ?? null});
    // trendrank-v1 (owner Dec 12 5:11 AM CT "Go live now"): rank by the owner's all-timeframes trend score (hour and day weigh
    // most; week, month, near highs, moving, steady), not the support-dip score. Coins without hourly candles keep 70% of the old score.
    const T = TREND_ON ? trendScore({h1, d1: cf?.d1?.rows || [], ch1h, ch24h, vol24h: sr?.vol24h ?? null, mcap: sr?.mcap ?? null, name: sym || sr?.symbol || '', btc24h: BTC24}) : null;
    if (TREND_ON) return {mint, symbol: sym, ...d, oldScore: d.score, score: T ? T.score : Math.round((d.score || 0) * 0.7), trend: T, stale: !p || !w?.lines, ch1h, ch24h};
    return {mint, symbol: sym, ...d, stale: !p || !w?.lines, ch1h, ch24h};
  };
  const active = fs.readdirSync(dir).filter(f => f.endsWith('-config.json')).map(f => ({f, key: f.replace('-config.json', ''), cfg: JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8'))}));
  for (const a of active.slice(MAX_BOUNCE)) {
    let st = {}; try { st = JSON.parse(fs.readFileSync(`${dir}/${a.key}.json`, 'utf8')); } catch (e) {}
    if (!st.pos && fs.existsSync(`${dir}/${a.f}`)) { fs.unlinkSync(`${dir}/${a.f}`); if (kv) (kv.del('f:bounce-data/' + a.f).catch(() => {}), kv.del('z:bounce-data/' + a.f).catch(() => {}) /* kvz-del: the compressed copy too, or the bot comes back on restart */); delete cache['bounce-data/' + a.f]; changed = true; say(`[funnel] ${a.cfg.coinName}: over the limit of ${MAX_BOUNCE} rotating bots, stopped (its learning is kept)`); }
  }
  const hunt = []; let lossOutN = 0;
  for (const a of active.slice(0, MAX_BOUNCE)) {
    if (!fs.existsSync(`${dir}/${a.f}`)) continue;
    let st = {}; try { st = JSON.parse(fs.readFileSync(`${dir}/${a.key}.json`, 'utf8')); } catch (e) {}
    // minmc-slots (owner 7:43 PM CT "why only 15 coins"): an idle rotating bot under $1M used to keep its slot while
    // being hidden, so 20 slots showed ~13-15 coins. Now it gives the slot back at once (never with a trade or a buy).
    { const mc = mcOf(a.cfg.contract, st); if (!(st.pos || st.pendingTx || st.exitPending || st.waiting === 'Buying') && mc > 0 && mc < (DIP_ON && a.cfg.dip ? DIP_MIN_MC : MINMC_USD)) {
      try { fs.unlinkSync(`${dir}/${a.f}`); } catch (e) {} if (kv) (kv.del('f:bounce-data/' + a.f).catch(() => {}), kv.del('z:bounce-data/' + a.f).catch(() => {}) /* kvz-del: the compressed copy too, or the bot comes back on restart */); delete cache['bounce-data/' + a.f]; changed = true;
      { const fm = fmem[a.cfg.contract] ||= {}; fm.mcBlockUntil = now() + 60 * 60e3; fm.demotedAt = now(); } // no flip-flop (EXFIL came back 1 min later on a different size reading)
      rotEvent({kind: 'demoted', coin: a.cfg.coinName, why: `market cap $${Math.round(mc / 1000)}K is under $1M`}); say(`[funnel] ${a.cfg.coinName} demoted: market cap $${Math.round(mc / 1000)}K is under $1M, slot freed (its learning is kept)`); continue; } }
    // lossout-v1 (owner Dec 8 8:3x PM CT "If we take a loss on a coin pause that coin for 6 hours ... Then rotate that coin out of
    // the hunt"; 8:25 PM "we shouldn't see any on this list that we've lost from today"): an idle hunt coin with a losing sale in
    // the last 6 h or since midnight CT leaves the hunt list and can't come back until 6 h after the loss AND the next CT midnight.
    // Its freed slot goes to a coin no bot has ever traded. Never touches a bot holding or buying. Env LOSS_OUT=off.
    if (BANNED.has(a.cfg.contract) && !(st.pos || st.pendingTx || st.exitPending || st.waiting === 'Buying')) { try { fs.unlinkSync(`${dir}/${a.f}`); } catch (e) {} if (kv) (kv.del('f:bounce-data/' + a.f).catch(() => {}), kv.del('z:bounce-data/' + a.f).catch(() => {})); delete cache['bounce-data/' + a.f]; changed = true; rotEvent({kind: 'demoted', coin: a.cfg.coinName, why: 'banned by the owner'}); say(`[funnel] ${a.cfg.coinName} removed: banned by the owner (never buy again)`); continue; }
    { const L = st.lossLock, dayStart = Math.floor((now() - 6 * 3.6e6) / 864e5) * 864e5 + 6 * 3.6e6;
      if (LOSS_OUT && L?.at && (now() - L.at < 6 * 3.6e6 || L.at >= dayStart) && !(st.pos || st.pendingTx || st.exitPending || st.waiting === 'Buying')) {
        try { fs.unlinkSync(`${dir}/${a.f}`); } catch (e) {} if (kv) (kv.del('f:bounce-data/' + a.f).catch(() => {}), kv.del('z:bounce-data/' + a.f).catch(() => {})); delete cache['bounce-data/' + a.f]; changed = true;
        const fm = fmem[a.cfg.contract] ||= {}, until = Math.max(L.at + 6 * 3.6e6, Math.floor((L.at - 6 * 3.6e6) / 864e5) * 864e5 + 864e5 + 6 * 3.6e6);
        fm.demotedAt = now(); fm.lossBlockUntil = until; fm.flushBlockUntil = Math.max(fm.flushBlockUntil || 0, until); lossOutN++;
        rotEvent({kind: 'demoted', coin: a.cfg.coinName, why: 'lost money on it today: out of the hunt until ' + new Date(until - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ') + ' CT'});
        say(`[funnel] ${a.cfg.coinName} demoted: losing sale at ${new Date(L.at - 6 * 3.6e6).toISOString().slice(11, 16)} CT, out of the hunt until ${new Date(until - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ')} CT (slot goes to a never-bought coin)`); continue; } }
    let startedAt = a.cfg._startedAt || 0; if (!startedAt) { try { startedAt = fs.statSync(`${dir}/${a.f}`).mtimeMs; } catch (e) {} }
    const sc = scoreOf(a.cfg.contract, a.cfg.coinName);
    { const r = scrRow[a.cfg.contract], i = st.info || {}; var upB = !!(UPDH_ON && ((i.ch1h >= 1 && i.ch24h >= 1) || (r?.ch1h >= 1 && r?.ch24h >= 1))); }
    hunt.push({upBoth: upB, dip: !!a.cfg.dip, mint: a.cfg.contract, name: a.cfg.coinName, key: a.key, f: a.f, holding: !!(st.pos || st.pendingTx || st.exitPending), buying: st.waiting === 'Buying', conf: st.confidence ?? null, startedAt, score: sc.stale ? null : sc.score, swing: sc.swing ?? null});
  }
  const cands = [];
  for (const c of list) {
    if (running.has(c.mint) || hunt.some(h => h.mint === c.mint)) continue;
    const sc = scoreOf(c.mint, c.symbol); FUNNEL.scores[c.mint] = sc;
    // bounce bots only buy a bounce at support, so a coin must be within 3 hourly swings above a support line to get one
    // owner (Dec 4 1:35 PM CT): a coin at the hot score gets a bot even away from support (momentum mode can buy it)
    // A runner can't reach 70 on the discovery score (it is built for dips at support), so a safe screener coin that is up on
    // the hour and the day with a volume spike also counts as hot (score raised to 70).
    { const mc = mcOf(c.mint); if (!(mc > 0) || mc < MINMC_USD || fmem[c.mint]?.mcBlockUntil > now()) continue; }
    if (fmem[c.mint]?.lossBlockUntil > now() || BANNED.has(c.mint)) continue; // lossout-v1, ban-v1 // minmc-v1: no new watch-list bot under $1M (or of unknown size)
    const sr = scrRow[c.mint], momHot = !!(sr?.safe && sr.ch1h > 0 && sr.ch24h > 0 && sr.flags?.volumeSpike);
    // updh-v1 (owner Dec 9 2:06 PM CT "they should always be the ones on top"): a safe $500K+ coin up 1%+ on the hour and the day is hot: first claim on a slot.
    const upBoth = !!(UPDH_ON && sr?.safe && sr.ch1h >= 1 && sr.ch24h >= 1);
    if (upBoth) { cands.push({mint: c.mint, symbol: c.symbol, score: TREND_ON && sc.trend ? sc.score : Math.max(sc.stale ? 0 : sc.score, HOT_SCORE), pool: watch[c.mint]?.pool || c.pool || '', hot: true, upBoth: true, swing: sc.swing ?? null}); continue; }
    if (!sc.stale && (sc.parts.find(p => p.k === 'support')?.pts > 0 || sc.score >= HOT_SCORE || momHot || sc.score >= 45 /* rot-fast-v1: any safe $1M+ coin scoring 45+ can fill a slot */)) cands.push({mint: c.mint, symbol: c.symbol, score: momHot && !(TREND_ON && sc.trend) ? Math.max(sc.score, HOT_SCORE) : sc.score, pool: watch[c.mint]?.pool || c.pool || '', swing: sc.swing ?? null, hot: momHot});
  }
  // pick-v1 (owner Dec 10 9:19 PM CT "Why is zcat not being looked at"): coins the owner names in rotate-now.json `mints` are
  // candidates even when their discovery score is low (still safe, $1M+, not banned, not loss-blocked).
  try { const rq = JSON.parse(fs.readFileSync(`${ROOT}/bot/rotate-now.json`, 'utf8')); if (now() - Date.parse(rq.at || '') < 3 * 3.6e6) for (const m of rq.mints || []) {
    if (cands.some(c => c.mint === m) || hunt.some(h => h.mint === m) || BANNED.has(m) || fmem[m]?.lossBlockUntil > now()) continue;
    const r = scrRow[m], mc = mcOf(m); if (!r?.safe || !(mc >= MINMC_USD)) continue; const sc = scoreOf(m, r.symbol); FUNNEL.scores[m] = sc;
    cands.push({mint: m, symbol: r.symbol, score: Math.max(sc.stale ? 0 : sc.score, FUNNEL_P.promoteMin), pool: watch[m]?.pool || '', owner: true, swing: sc.swing ?? null}); } } catch (e) {}
  for (const h of hunt) FUNNEL.scores[h.mint] = scoreOf(h.mint, h.name);
  const dipHunt = hunt.filter(h => h.dip), normHunt = hunt.filter(h => !h.dip);
  const dec = rotate({cands, hunt: normHunt, mem: fmem, slots: MAX_BOUNCE - (DIP_ON ? DIP_SLOTS : 0)});
  // dip-v1 pool: fill DIP_SLOTS with safe $250K-$1M screener coins, most dipped first (from the screener's 2-hour 5-min chart);
  // an idle dip coin that stays out of any dip (<5% under its recent high) for 45+ min is swapped for a better one. To make room
  // the first time, the weakest idle normal bots (not holding/buying) leave, up to 4 a minute.
  if (DIP_ON) try {
    const inHunt = new Set(hunt.map(h => h.mint)), offOf = r => { const a = (r?.spark5m || []).filter(x => x > 0); if (a.length < 6) return null; return (1 - a[a.length - 1] / Math.max(...a)) * 100; };
    const dc = (SCR?.coins || []).filter(r => r.safe && r.mcap >= DIP_MIN_MC && r.mcap < 1e6 && !inHunt.has(r.mint) && !running.has(r.mint) && !BANNED.has(r.mint) && !(fmem[r.mint]?.lossBlockUntil > now()) && !(fmem[r.mint]?.dipOutUntil > now()))
      .map(r => ({mint: r.mint, symbol: r.symbol, score: Math.round(offOf(r) ?? 0), off: offOf(r), pool: watch[r.mint]?.pool || '', dip: true})).sort((x, y) => (y.off ?? -1) - (x.off ?? -1));
    const out = [];
    for (const b of dipHunt) { const r = scrRow[b.mint], off = offOf(r), m = fmem[b.mint] ||= {};
      if (off != null && off < 5) m.dipFlatSince ||= now(); else m.dipFlatSince = 0;
      if (!b.holding && !b.buying && (!r?.safe || (m.dipFlatSince && now() - m.dipFlatSince > 45 * 60e3)) && dc.length > out.length && now() - (b.startedAt || 0) > 45 * 60e3) out.push(b); }
    const used = hunt.length - dec.demote.length + dec.promote.length, free = Math.max(0, MAX_BOUNCE - used);
    const want = Math.min(dc.length, Math.max(0, DIP_SLOTS - dipHunt.length + out.length));
    const normOver = Math.max(0, normHunt.length - dec.demote.length + dec.promote.length - (MAX_BOUNCE - DIP_SLOTS));
    const gone = new Set(dec.demote.map(d => d.bot.mint));
    const makeRoom = normHunt.filter(h => !h.holding && !h.buying && !gone.has(h.mint)).sort((x, y) => (x.conf ?? -1) - (y.conf ?? -1)).slice(0, Math.min(4, normOver, Math.max(0, want - out.length - free)));
    const ins = dc.slice(0, Math.min(want, out.length + free + makeRoom.length));
    for (const b of out) { fmem[b.mint].dipOutUntil = now() + 2 * 3.6e6; dec.demote.push({bot: b, why: 'dip slot: no dip for 45+ min, swapped for a more dipped sub-$1M coin'}); }
    for (const b of makeRoom) dec.demote.push({bot: b, why: `made room for the dip-rule slots (owner Dec 9): buy confidence ${b.conf ?? '?'}`});
    for (const c of ins) dec.promote.push({...c, why: `dip-rule slot (sub-$1M, owner Dec 9): ${c.off == null ? '?' : c.off.toFixed(1)}% under its 2-hour high`});
  } catch (e) { say('[funnel] dip pool error: ' + e.message); }
  { // lossout-v1: the slots freed by losers go to the best coins no bot has ever traded (non-calm first). The count is kept
    // until filled, because right after a restart there are no fresh coin scores yet.
    const R = fmem._lossRefill ||= {n: 5 /* first run: the 5 slots freed from Dec 8's losers at 8:30 PM CT */}; if (lossOutN) { R.n = Math.min(MAX_BOUNCE, (R.n || 0) + lossOutN); R.demotedAt = now(); }
    if (R.n > 0) {
      const swapP = dec.promote.filter(c => !/^(hot: )?discovery score \d+ \(/.test(c.why)), freeP = dec.promote.filter(c => !swapP.includes(c)), taken = new Set(swapP.map(c => c.mint));
      const free = Math.max(0, MAX_BOUNCE - hunt.length + dec.demote.length - swapP.length);
      const bought = new Set(); for (const v of Object.values(stateFiles())) if (v?.cfg?.contract && (v.pos || v.closed?.length || v.positions?.length || v.liveHistory?.closed?.length)) bought.add(v.cfg.contract);
      const calm = c => !c.hot && c.swing != null && c.swing < FUNNEL_P.flatSwing;
      const nb = cands.filter(c => !taken.has(c.mint) && !bought.has(c.mint) && !(fmem[c.mint]?.flushBlockUntil > now())).sort((x, y) => calm(x) - calm(y) || y.score - x.score).slice(0, Math.min(R.n, free))
        .map(c => ({...c, why: `never-bought coin for a slot freed by a loss (owner Dec 8): discovery score ${c.score}`}));
      const nbSet = new Set(nb.map(c => c.mint));
      dec.promote = [...swapP, ...nb, ...freeP.filter(c => !nbSet.has(c.mint))].slice(0, swapP.length + free);
      R.n -= nb.length; R.demotedAt = now();
    }
  }
  // never-bought pin: the coins brought in for the owner stay on the hunt list 24 h (normal rotation can't swap them out)
  try { const FLp = JSON.parse(fs.readFileSync(`${dir}/funnel-flush.json`, 'utf8')); if ((FLp.mode === 'never-bought' || FLp.mode === 'never-used') && now() - FLp.reqAt < 864e5) {
    const pin = new Set((FLp.in || []).map(c => c.mint)), before = dec.demote.length; dec.demote = dec.demote.filter(d => !pin.has(d.bot.mint));
    const cut = before - dec.demote.length; if (cut > 0) dec.promote = dec.promote.slice(0, Math.max(0, dec.promote.length - cut)); } } catch (e) {}
  // fresh-hunt (owner Dec 8 9:42 AM CT "Rotate the coins in the hunt give me all new ones that have a high confidence"): one-time
  // swap of every hunt bot that was idle when bot/rotate-now.json was committed for the best-scoring new safe $1M+ coins. Bots
  // holding or buying a trade are never touched; same safety/$1M/calm-coin filters as normal rotation; swapped-out coins can't
  // come back for 2 h. Up to 10 swaps a minute, one out for one in (memory-neutral), until no old idle bot or no candidate is left.
  try {
    let req = null; try { req = JSON.parse(fs.readFileSync(`${ROOT}/bot/rotate-now.json`, 'utf8')); } catch (e) {}
    const ff = `${dir}/funnel-flush.json`; let FL = {}; try { FL = JSON.parse(fs.readFileSync(ff, 'utf8')); } catch (e) {}
    const reqAt = Date.parse(req?.at || '');
    if (reqAt && reqAt !== FL.reqAt && now() - reqAt < 3 * 3.6e6) { FL = {reqAt, startedAt: now(), old: hunt.map(h => h.mint), out: [], in: [], mode: req.mode || 'fresh', count: req.count || 99, maxConf: req.maxConf, mints: req.mints, keep: req.keep || [], hotOnly: !!req.hotOnly}; for (const m of req.mints || []) if (fmem[m]) { delete fmem[m].mcBlockUntil; delete fmem[m].flushBlockUntil; } /* owner-picked coins: lift the old size/swap blocks */ say('[funnel] fresh hunt requested by the owner: swapping every idle hunt coin for new ones'); }
    if (FL.reqAt && !FL.done) {
      const gone = new Set(dec.demote.map(d => d.bot.mint)), taken = new Set(dec.promote.map(c => c.mint)), old = new Set(FL.old);
      const outs = hunt.filter(h => old.has(h.mint) && !h.holding && !h.buying && !h.dip /* dip-v1 slots keep their own pool */ && !gone.has(h.mint) && !(FL.keep || []).includes(h.mint) /* keep: owner-watched coins stay */ && (FL.mode !== 'any' || (h.conf ?? -1) < (FL.maxConf ?? 50))).sort((x, y) => (x.conf ?? -1) - (y.conf ?? -1));
      // never-bought (owner Dec 8 10:25 AM CT "Rotate the coins in hunt with ones that we've never bought before I want to see 10"):
      // only coins no bot has ever traded (no sale, no open or past position in any state file); calm coins allowed; stops at `count`.
      const nb = FL.mode === 'never-bought' || FL.mode === 'never-used', bought = new Set(); // never-used (owner Dec 9 7:48 AM CT "Ones we never used before"): no state file at all = never watched or traded
      if (nb) for (const v of Object.values(stateFiles())) if (v?.cfg?.contract && (FL.mode === 'never-used' || v.pos || v.closed?.length || v.positions?.length || v.liveHistory?.closed?.length)) bought.add(v.cfg.contract);
      if (FL.mode === 'never-used') for (const [m, v] of Object.entries(fmem)) if (v?.demotedAt) bought.add(m);
      // any (owner Dec 10 2:04 PM CT "Swap the coins out man"): coins watched before are fine and calm coins are allowed; only
      // hunt coins under maxConf (default 50) go out; hot coins first, then by discovery score
      const anyM = FL.mode === 'any', want = Array.isArray(FL.mints) && FL.mints.length ? new Set(FL.mints) : null; // mints: only these coins come in (owner picks)
      const ins = cands.filter(c => (!want || want.has(c.mint)) && (!FL.hotOnly || c.hot) /* hotOnly: only coins up 1%+ on the hour and the day (running now) */ && !taken.has(c.mint) && !old.has(c.mint) && !BANNED.has(c.mint) && !(fmem[c.mint]?.flushBlockUntil > now()) && !(fmem[c.mint]?.lossBlockUntil > now()) && (nb ? !bought.has(c.mint) : anyM ? c.score >= FUNNEL_P.promoteMin : (c.hot || !(c.swing != null && c.swing < FUNNEL_P.flatSwing)) && c.score >= FUNNEL_P.promoteMin)).sort((x, y) => anyM ? ((y.hot ? 1 : 0) - (x.hot ? 1 : 0)) || y.score - x.score : y.score - x.score);
      const n = Math.min(10, outs.length, ins.length, Math.max(0, (FL.count || 99) - FL.in.length));
      FL.last = {at: now(), outs: outs.length, cands: cands.length, ins: ins.length, top: cands.slice().sort((x, y) => y.score - x.score).slice(0, 20).map(c => `${c.symbol} ${c.score} sw${c.swing == null ? '?' : c.swing.toFixed(1)}`), list: list.length, hunt: hunt.length};
      for (let i = 0; i < n; i++) { const o = outs[i], c = ins[i]; const fm = fmem[o.mint] ||= {}; fm.demotedAt = now(); fm.flushBlockUntil = now() + 2 * 3.6e6;
        dec.demote.push({bot: o, why: `swapped for ${c.symbol} (fresh hunt, owner Dec 8): it had buy confidence ${o.conf ?? '?'}, discovery ${o.score ?? 'stale'}`});
        dec.promote.push({...c, why: `fresh hunt (owner Dec 8): discovery score ${c.score}, replaced ${o.name}`});
        FL.out.push({coin: o.name, conf: o.conf, score: o.score}); FL.in.push({coin: c.symbol, score: c.score, mint: c.mint}); }
      if (!outs.length || FL.in.length >= (FL.count || 99) || (n < Math.min(outs.length, 10) && cands.length >= 5 && now() - FL.startedAt > 15 * 60e3) || now() - FL.startedAt > 2 * 3.6e6) { FL.done = now(); FL.leftOld = outs.slice(n).map(h => h.name); say(`[funnel] fresh hunt finished: ${FL.out.length} swapped out, ${FL.in.length} new coins in${FL.leftOld.length ? ', kept (no better new coin): ' + FL.leftOld.join(', ') : ''}`); }
      fs.writeFileSync(ff, JSON.stringify(FL));
    }
  } catch (e) { say('[funnel] fresh hunt error: ' + e.message); }
  // Resource-aware replacement (ChatGPT 10:33 PM #20-21): at level 1 a promotion may only REPLACE a demoted bot (one out,
  // one in, memory-neutral); net additions wait. At level 2+ nothing new starts.
  if (MEM.level === 1 && dec.promote.length) { const out = dec.demote.length + lossOutN; if (dec.promote.length > out) { if (now() - (FUNNEL.heldSaid || 0) > 10 * 60e3) { FUNNEL.heldSaid = now(); say(`[funnel] memory level 1: ${dec.promote.length - out} extra promotion(s) held; swaps still allowed`); } dec.promote = dec.promote.slice(0, out); } }
  if (MEM.level >= 2 && dec.promote.length) { if (now() - (FUNNEL.heldSaid || 0) > 10 * 60e3) { FUNNEL.heldSaid = now(); say(`[funnel] memory load level ${MEM.level}: ${dec.promote.length} promotion(s) held back`); } dec.promote = []; dec.demote = dec.demote.filter(d => !/^swapped/.test(d.why)); }
  const logEv = (kind, sym, why, extra = {}) => rotEvent({kind, coin: sym, why, ...extra});
  for (const {bot, why} of dec.demote) {
    try { fs.unlinkSync(`${dir}/${bot.f}`); } catch (e) {} if (kv) (kv.del('f:bounce-data/' + bot.f).catch(() => {}), kv.del('z:bounce-data/' + bot.f).catch(() => {}) /* kvz-del: the compressed copy too, or the bot comes back on restart */); delete cache['bounce-data/' + bot.f];
    changed = true; logEv('demoted', bot.name, why); say(`[funnel] ${bot.name} demoted: ${why} (its learning is kept)`);
  }
  for (const c of dec.promote) {
    const key = c.mint.slice(0, 8);
    fs.writeFileSync(`${dir}/${key}-config.json`, JSON.stringify({
      _note: `HUNT LIST (owner, Dec 3 rotation): promoted ${new Date().toISOString().slice(0, 16)} UTC, ${c.why}. Rug-checked, bounce rule only, every normal buy rule applies. Real money, sized as a % of the balance.`,
      _startedAt: now(), _promotedWhy: c.why,
      coinName: c.symbol, contract: c.mint, pool: c.pool || '', auto: true, bounceOnly: true, ...(c.dip ? {dip: true} : {}),
      budget: 25, buySize: 25, takeProfitPct: 30, stopLossPct: 15, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, trailStartPct: 0, trailPct: 20,
      maxSlippagePct: 2, maxPriceImpactPct: 3, buySlippagePct: 1.5, dailyLossLimit: 8, totalLossLimit: 25, maxBuysPerDay: 4,
      minLiquidity: 50000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''}, null, 1));
    changed = true; logEv('promoted', c.symbol, c.why); say(`[funnel] ${c.symbol} promoted to the hunt list: ${c.why}`);
  }
  // ---- Shared idle-watch pool (pool-v2, bot/pool.mjs): park rotating bots that are clearly nowhere near a buy; wake them on
  // any developing-setup sign; stratified recall probes; a wake record per wake (trigger, latency, authoritative result, buy).
  try {
    poolLoad(); const t = now(), demotedKeys = new Set(dec.demote.map(d => d.bot.key));
    POOL.confHist ||= {}; POOL.sigSince ||= {}; POOL.probeIdx ||= 0;
    for (const k of Object.keys(POOL.parked)) if (demotedKeys.has(k) || !fs.existsSync(`${dir}/${k}-config.json`)) delete POOL.parked[k];
    let rsv = {}; try { rsv = JSON.parse(fs.readFileSync(`${ROOT}/.data/cash-reservations.json`, 'utf8')); } catch (e) {}
    const reserved = key => { const v = rsv[`${dir}/${key}.json`]; return !!(v && v.until > t); };
    const chs = Object.values(FUNNEL.scores).map(x => x.ch1h).filter(Number.isFinite).sort((x, y) => x - y), mktCh1h = chs.length >= 5 ? chs[Math.floor(chs.length / 2)] : null;
    const sigOf = (mint, sym, parkScore = null) => { const sc = FUNNEL.scores[mint] || scoreOf(mint, sym), bp = bestPrice(mint), price = bp?.usdPrice ?? wp[mint]?.usdPrice ?? null;
      const sup = watch[mint]?.lines && price ? levelsAt(watch[mint].lines, price).sup?.v ?? null : null, inf = infos[mint] && t - (infoAtMs[mint] || 0) < 5 * 60e3 ? infos[mint] : null;
      const score = sc.stale ? null : sc.score;
      return {score, supportPts: sc.parts?.find(p => p.k === 'support')?.pts ?? 0, ch1h: sc.ch1h ?? null, ch24h: sc.ch24h ?? null, price, priceAgeS: bp?.at ? Math.round((t - bp.at) / 1e3) : null,
        candleAgeMin: CF[mint]?.h1?.at ? Math.round((t - CF[mint].h1.at) / 60e3) : null,
        f: POOLX.features({h1: CF[mint]?.h1?.rows || [], price, t, info: inf, support: sup, ch1h: sc.ch1h ?? null, ch24h: sc.ch24h ?? null, mktCh1h, score, parkScore})}; };
    const track = (r, st, fresh) => { // authoritative evaluation by the woken thread (point in time: only state written after the wake)
      if (!fresh || !(st.updated > r.at) || r.done) return;
      const conf = st.pos ? null : st.confidence ?? null;
      if (r.readyAt == null) { r.readyAt = st.updated; r.firstConf = conf; r.firstBlocked = String(st.blocked || st.waiting || '').slice(0, 120); }
      if (conf != null) r.maxConf = Math.max(r.maxConf ?? 0, conf);
      if (conf != null && conf >= 70 && r.at70 == null) { r.at70 = st.updated; r.price70 = st.price ?? null; }
      if (st.pos && (st.pos.at ?? t) >= r.at && !r.bought) { r.bought = true; r.buyAt = st.pos.at ?? t; r.buyPrice = st.pos.entry ?? null; }
    };
    const ph = [];
    for (const a of active.slice(0, MAX_BOUNCE)) {
      if (!fs.existsSync(`${dir}/${a.f}`) || POOL.parked[a.key] || demotedKeys.has(a.key)) continue;
      let st = {}; try { st = JSON.parse(fs.readFileSync(`${dir}/${a.key}.json`, 'utf8')); } catch (e) {}
      // only readings written by THIS process's thread count (MB-63, Dec 4: right after a restart the state file still held the
      // old process's confidence and the discovery scores were not warm, so Bonk/Fartcoin/PENGU parked 1-3 min after boot on
      // stale lows with a startup discovery score of 15, then "woke" on a fake +65 score jump)
      const fresh = st.updated && t - st.updated < 3 * 60e3 && st.updated > POOL_BOOT + 60e3, conf = fresh ? st.confidence ?? null : null;
      POOL.lowSince[a.key] = conf != null && conf < POOLX.P.parkConf ? (POOL.lowSince[a.key] || t) : 0;
      if (conf != null) POOL.confHist[a.key] = (POOL.confHist[a.key] || []).concat([[t, conf]]).filter(x => t - x[0] <= 8 * 60e3);
      for (const r of POOL.probes) if (r.key === a.key) track(r, st, fresh);
      for (const r of POOL.wakes) if (r.key === a.key && t - r.at < 30 * 60e3) track(r, st, fresh);
      ph.push({key: a.key, holding: !!st.pos, buying: st.waiting === 'Buying', pending: !!st.pendingTx || !!st.exitPending, reserved: reserved(a.key),
        owned: OWNERS.size ? OWNERS.get(a.cfg.contract) === 'bounce-' + a.key : true, conf, confHist: POOL.confHist[a.key], lowSince: POOL.lowSince[a.key],
        startedAt: Math.max(POOL.wokeAt[a.key] || 0, a.cfg._startedAt || 0, POOL_BOOT), probeUntil: POOL.probes.find(p => p.key === a.key && !p.done)?.until || 0, sig: sigOf(a.cfg.contract, a.cfg.coinName)});
    }
    for (const pr of POOL.probes) if (!pr.done && t > pr.until) { pr.done = true; logEv('probe done', pr.symbol, `recall probe (${pr.cat || 'v1'}): best buy confidence ${pr.maxConf ?? 'none'}${(pr.maxConf ?? 0) >= 70 ? ' (MISSED by the wake rules: false negative)' : ' (true negative)'}`, {score: 'buy confidence v1', cat: pr.cat, prob: pr.prob}); }
    for (const w of POOL.wakes) if (!w.done && t - w.at >= 30 * 60e3) { w.done = true; w.result = (w.maxConf ?? 0) >= 70 ? 'true positive' : 'false positive'; }
    for (const k of Object.keys(POOL.parked)) { const p = POOL.parked[k]; p.sig = sigOf(p.mint, p.symbol, p.parkScore ?? null);
      if (POOLX.wakeWhy(p.sig)) POOL.sigSince[k] ||= t; else delete POOL.sigSince[k]; }
    // Parked-coin coverage for the comparison log (cmp-v1, Dec 4): parked coins have no bot thread, so no V1/V2/V3 exist
    // for them. The server records the SAME outcome rules (horizons, race, the six exit policies on a $10 paper position)
    // every 60 min per parked coin on the shared 1-min prices, with the discovery score and the confidence it was parked at.
    try { POOL.cmpOpen ||= []; POOL.cmpLog ||= []; POOL.cmpLast ||= {};
      for (const r of POOL.cmpOpen) { const bp = bestPrice(r.mint), px = bp?.usdPrice; if (!(px > 0)) continue;
        if (cmpStep(r, px, r.lastPx || null, null, t)) POOL.cmpLog.push(cmpCompact(r)); r.lastPx = px; }
      POOL.cmpOpen = POOL.cmpOpen.filter(r => !r.done); POOL.cmpLog = POOL.cmpLog.filter(r => t - r.at < 2 * 864e5).slice(-60);
      for (const [k, p] of Object.entries(POOL.parked)) { if (t - (POOL.cmpLast[p.mint] || 0) < CMP_EVERY) continue;
        const px = bestPrice(p.mint)?.usdPrice, rows = (CF[p.mint]?.h1?.rows || []).slice(-20).filter(x => x.l > 0).map(x => (x.h / x.l - 1) * 100).sort((a, b) => a - b);
        if (!(px > 0) || rows.length < 6) continue; const rg = rows[rows.length >> 1];
        const plan = {cls: 'intraday', range: +rg.toFixed(2), stopPct: Math.min(10, Math.max(3, 1.5 * rg)), arm: Math.min(8, Math.max(4, rg)), tp1: Math.min(15, Math.max(8, 2 * rg)), hr: +rg.toFixed(2)};
        const r = cmpNew({t, price: px, plan, scores: {v1: null, v1NoRug: null, v2: null, v3: null, discovery: p.sig?.score ?? null, parkedConf: p.parkConf ?? null}, meta: {coin: p.symbol, mint: p.mint, src: 'parked', dem: infos[p.mint] && now() - (infoAtMs[p.mint] || 0) < 120e3 ? {...demandSnap(dsTx[p.mint] && now() - dsTx[p.mint].at < 60e3 ? {...infos[p.mint], _ds: dsTx[p.mint]} : infos[p.mint], infoAtMs[p.mint]), ageS: Math.round((now() - infoAtMs[p.mint]) / 1000)} : null}});
        r.blocked = 'parked (no bot thread)'; r.lastPx = px; POOL.cmpOpen.push(r); POOL.cmpLast[p.mint] = t; }
      for (const m of Object.keys(POOL.cmpLast)) if (t - POOL.cmpLast[m] > 864e5) delete POOL.cmpLast[m];
    } catch (e) { say('[pool cmp] ' + String(e.message).slice(0, 120)); }
    const free = MEM.level === 0 ? Infinity : MEM.level === 1 ? Math.max(0, (MEM.idleCap ?? 0) - runningIdle()) : 0;
    const pd = POOLX.decide({hunt: ph, parked: POOL.parked, t, level: MEM.level, lastProbeAt: POOL.lastProbeAt, freeSlots: free, probeIdx: POOL.probeIdx});
    for (const x of pd.park) { const a = active.find(y => y.key === x.key); if (!a) continue; const sg = ph.find(h => h.key === x.key)?.sig || sigOf(a.cfg.contract, a.cfg.coinName);
      POOL.parked[x.key] = {since: t, mint: a.cfg.contract, symbol: a.cfg.coinName, why: x.why, sig: sg, parkScore: sg.score, parkConf: x.conf, promotedAt: a.cfg._startedAt || null};
      delete POOL.confHist[x.key];
      changed = true; logEv('parked', a.cfg.coinName, x.why + '; thread stopped, still watched by the shared pool, learning kept', {worker: 'terminated', score: 'buy confidence v1', fast: !!x.fast, mem: MEM.level}); }
    for (const x of pd.wake) { const p = POOL.parked[x.key]; if (!p) continue; delete POOL.parked[x.key]; POOL.wokeAt[x.key] = t; POOL.lowSince[x.key] = 0;
      const rec = {key: x.key, mint: p.mint, symbol: p.symbol, at: t, why: x.why, prevScore: p.parkScore ?? null, score: p.sig?.score ?? null, price: p.sig?.price ?? null, priceAgeS: p.sig?.priceAgeS ?? null,
        candleAgeMin: p.sig?.candleAgeMin ?? null, f: p.sig?.f || {}, parkedMin: Math.round((t - p.since) / 60e3), mem: MEM.level, rssMiB: Math.round(rssMiB())};
      if (x.probe) { POOL.lastProbeAt = t; POOL.probeIdx = x.nextIdx ?? 0; POOL.probes.push({...rec, until: t + POOLX.P.probeRunMin * 60e3, cat: x.cat, prob: x.prob, n: x.n, method: x.method}); POOL.probes = POOL.probes.filter(q => t - q.at < 7 * 864e5).slice(-300); }
      else { POOL.wakes.push({...rec, triggers: x.triggers, cls: x.cls, detectedAt: POOL.sigSince[x.key] || t}); POOL.wakes = POOL.wakes.filter(q => t - q.at < 7 * 864e5).slice(-400); }
      delete POOL.sigSince[x.key];
      changed = true; logEv(x.probe ? 'probe' : 'woke', p.symbol, x.why + '; thread started with its saved state (learning restored)', {worker: 'created', score: 'discovery v1', cls: x.cls, triggers: x.triggers, cat: x.cat, mem: MEM.level}); }
    poolSave();
  } catch (e) { say('[pool] ' + String(e.message).slice(0, 160)); }
  try { fs.writeFileSync(memFile, JSON.stringify(Object.fromEntries(Object.entries(fmem).filter(([, v]) => now() - (v.demotedAt || 0) < 864e5 || v.okChecks || v.lowSince)))); } catch (e) {}
  const near = cands; FUNNEL.at = now(); FUNNEL.qualified = list.length; FUNNEL.scored = cands.length;
  fs.writeFileSync(`${dir}/active.json`, JSON.stringify(fs.readdirSync(dir).filter(f => f.endsWith('-config.json')).map(f => { const c = JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8')); return {key: f.replace('-config.json', ''), mint: c.contract, symbol: c.coinName}; })));
  if (now() - (bounceSaidAt || 0) > 10 * 60e3) { bounceSaidAt = now(); say(`[bounce] watching ${list.length} coins, chart lines loaded for ${list.filter(c => watch[c.mint]?.lines).length}, ${near.length} near support, ${fs.readdirSync(dir).filter(f => f.endsWith('-config.json')).length}/${MAX_BOUNCE} bounce bots running`); }
  if (changed) reconcile();
}
let bounceSaidAt = 0;
// Funnel snapshot for the dashboard (owner, Dec 3): counts per level, the hunt list with the REAL buy confidence and its
// color band, the ranked broader watchlist (discovery score, which is not buy confidence), promotions/demotions with
// reasons, and repeat-trading stats per coin. Written once a minute; read-only.
function funnelSnap() {
  if (!started) return; rotHistLoad();
  const t = now(), tiers = SCR?.tiers || {}, hunt = [];
  for (const b of bots.values()) {
    let cfg = {}, st = {}; try { cfg = JSON.parse(b.cfgText); } catch (e) {} try { st = JSON.parse(fs.readFileSync(`${ROOT}/.data/${b.c.branch}/${b.c.file}`, 'utf8')); } catch (e) {}
    if (st.mode !== 'live') continue;
    const stale = !st.updated || t - st.updated > 3 * 60e3, conf = st.pos ? null : st.confidence ?? null, bd = band(conf, stale);
    hunt.push({id: b.c.id, coin: cfg.coinName, mint: cfg.contract, kind: /^bounce-/.test(b.c.id) ? 'rotating' : /^auto-/.test(b.c.id) ? 'screener' : 'owner',
      holding: !!st.pos, pnlPct: st.pos && st.price && st.pos.entry ? +((st.price / st.pos.entry - 1) * 100).toFixed(1) : null, conf, ...bd, stale,
      blocked: st.pos ? null : String(st.blocked || st.waiting || '').slice(0, 140), discovery: FUNNEL.scores[cfg.contract]?.score ?? null,
      upBoth: !st.pos && UPDH_ON && st.info?.ch1h >= 1 && st.info?.ch24h >= 1 && (st.info?.mcap ?? 0) >= MINMC_USD, ch1h: st.info?.ch1h ?? null, ch24h: st.info?.ch24h ?? null,
      plan: st.pos ? null : st.planPreview || null, setup: st.opp2?.primary || null, promotedWhy: cfg._promotedWhy || null, since: cfg._startedAt || null});
  }
  const sec = h => h.holding ? 'OPEN POSITIONS' : h.upBoth ? 'UP ON THE HOUR AND THE DAY' : h.band === 'PRIME' ? 'PRIME' : h.band === 'STRONG' ? 'IN THE HUNT' : h.band === 'DEVELOPING' ? 'DEVELOPING' : 'BROADER WATCHLIST';
  for (const h of hunt) h.section = sec(h);
  // ticker status, separate from worker status (ChatGPT 11:20 PM #17): Funded / Execution-ready / Developing / Hunt for coins
  // with a thread; parked coins are listed in pool.parked as Parked or Developing (parked). A thread gives no ticker preference.
  for (const h of hunt) { const k = h.id.replace(/^bounce-/, ''), tr = POOLX.confTrend(POOL.confHist?.[k], t);
    h.status = h.holding ? 'Funded' : h.stale ? 'Data loading' : h.conf >= 70 ? 'Execution-ready' : (tr != null && tr >= POOLX.P.risingPts) || h.conf >= 50 ? 'Developing' : 'Hunt'; }
  const order = {'OPEN POSITIONS': 0, 'UP ON THE HOUR AND THE DAY': 0.5, PRIME: 1, 'IN THE HUNT': 2, DEVELOPING: 3, 'BROADER WATCHLIST': 4};
  hunt.sort((a, b) => order[a.section] - order[b.section] || (b.conf ?? -1) - (a.conf ?? -1));
  const inHunt = new Set(hunt.map(h => h.mint));
  const watchlist = Object.values(FUNNEL.scores).filter(s => !inHunt.has(s.mint)).sort((a, b) => (b.stale ? -1 : b.score) - (a.stale ? -1 : a.score)).slice(0, 40)
    .map(s => ({coin: s.symbol, mint: s.mint, discovery: s.stale ? null : s.score, stale: s.stale, missing: s.missing, why: s.parts.filter(p => p.pts < p.max).map(p => p.why).slice(0, 3)}));
  let rs = null; try { const h = JSON.parse(fs.readFileSync(`${branchDir('audit-data')}/history.json`, 'utf8')); rs = repeatStats(h.trades || [], h.positions || []); } catch (e) {}
  const attractive = hunt.filter(h => !h.holding && !h.stale && h.conf >= 70).length;
  const out = {at: t, v: FUNNEL_VERSION, params: FUNNEL_P,
    levels: {broad: tiers.broad ?? null, liquidityOk: tiers.liquidityOk ?? null, screened: tiers.listed ?? null, qualified: FUNNEL.qualified, detailed: Object.values(FUNNEL.scores).filter(s => !s.stale).length,
      hunt: hunt.filter(h => !h.holding).length, funded: hunt.filter(h => h.holding).length, rotatingSlots: MAX_BOUNCE, screenerAt: SCR?.updated || null},
    noneAttractive: attractive === 0, attractive, hunt, watchlist, events: FUNNEL.events.slice(0, 40), repeat: rs,
    pool: {v: POOLX.POOL_VERSION, params: POOLX.P, parked: Object.values(POOL.parked).map(p => { const w = POOLX.wakeWhy(p.sig || {}); return {coin: p.symbol, mint: p.mint, since: p.since, why: p.why, discovery: p.sig?.score ?? null, parkScore: p.parkScore ?? null, ch1h: p.sig?.ch1h ?? null, status: w ? 'Developing (parked, waiting for a slot)' : 'Parked', signal: w?.why || null}; }),
      recall: POOLX.recall(POOL.probes, POOL.wakes), probes: POOL.probes.slice(-10), wakes: POOL.wakes.slice(-15), wakes24h: POOL.wakes.filter(w => t - w.at < 864e5).length, wakesReached70: POOL.wakes.filter(w => t - w.at < 864e5 && (w.maxConf ?? 0) >= 70).length, threadsRunning: runningIdle()},
    note: 'Ticker colors use the real buy confidence (needs 70+ to buy). Discovery score only ranks coins without a bot; it never buys.'};
  try { fs.writeFileSync(`${branchDir('audit-data')}/funnel.json`, JSON.stringify(out)); } catch (e) {}
}
setInterval(() => { try { funnelSnap(); } catch (e) { say('[funnel] snapshot: ' + e.message); } }, 60e3);

// ---- MB-48 (Dec 3, master assignment #6): ONE Jupiter request queue for the whole server ----
// Every Jupiter call from every bot thread (quotes, swap builds, balance reads) and the server's own feeds goes through
// here, served in priority order: 1 emergency exit, 2 protective sell quote, 3 sell swap build, 4 pending/sell checks,
// 5 position management, 6 adds, 7 new buys, 8 discovery/info, 9 research (readiness dry runs). A "too many requests"
// answer pauses EVERYONE (doubling backoff), and a request that waited past its limit is refused instead of being sent
// late (a stale quote is never handed back to be signed: the bot re-quotes).
// jup-key (Dec 4 10:40 PM CT): the public lite-api was refusing ~80% of calls ("too many requests"), so sell checks and
// the coin-info feed timed out. With the free JUP_API_KEY set (already in Render for limit orders), every queued call
// uses api.jup.ag with the key (its own rate limit); a refused key falls back to lite-api automatically.
const JUP_KEYED = 'https://api.jup.ag', JUP_KEY = (process.env.JUP_API_KEY || '').trim(); let JUP_KEY_BAD = false;
if (JUP_KEY) console.log('Jupiter calls go through api.jup.ag with the free API key (lite-api as backup).');
const JQ_GAP = +(process.env.JUP_GAP_MS || 150), JQ_CONC = +(process.env.JUP_CONC || 3);
const JQ = {q: [], active: 0, lastAt: 0, backoffUntil: 0, backoffMs: 0, seq: 0, timer: null,
  stats: {since: Date.now(), byPrio: {}, limited: 0, timeouts: 0, errors: 0}};
const jqMaxWait = p => p <= 3 ? 20e3 : p <= 5 ? 30e3 : p <= 7 ? 15e3 : 60e3;
// Dec 3 6 PM CT (ChatGPT supplement): success rates by request TYPE, so selling reliability is measured on its own.
function jqKind(path, prio) {
  if (path.startsWith('/price/')) return 'prices';
  if (path.startsWith('/tokens/')) return 'token info';
  if (path.startsWith('/ultra/v1/balances')) return 'balances';
  const sell = prio <= 4, research = prio >= 9;
  if (path.startsWith('/swap/v1/quote')) return research ? 'research quote' : sell ? 'sell quote' : 'buy quote';
  if (path.startsWith('/swap/v1/swap')) return research ? 'research swap build' : sell ? 'sell swap build' : 'buy swap build';
  return 'other';
}
function jqKs(k) { return (JQ.stats.byKind ||= {})[k] ||= {requests: 0, ok: 0, refusedFinal: 0, expiredUnsent: 0, errors: 0, attempts: 0, attempts429: 0, shared: 0, waitMsSum: 0, waitMsMax: 0}; }
function jupQueued(path, {method = 'GET', body = null, prio = 8, maxWaitMs, label = ''} = {}) {
  { const k = prio + ' ' + (label || path.split('?')[0].slice(0, 22)); (JQ.stats.byLabel ||= {})[k] = (JQ.stats.byLabel[k] || 0) + 1; }
  const kind = jqKind(path, prio), ks = jqKs(kind); ks.requests++;
  // Duplicate GETs (same path) already waiting share ONE request instead of queueing again (a bot that gave up and
  // asked again, or two bots asking for the same thing): saves capacity for protective sells.
  if (method === 'GET') { const dup = JQ.q.find(x => x.method === 'GET' && x.path === path); if (dup) { ks.shared++; dup.prio = Math.min(dup.prio, prio); return new Promise((resolve, reject) => dup.extra.push({resolve, reject})); } }
  return new Promise((resolve, reject) => {
    JQ.q.push({path, method, body, prio, label, kind, extra: [], at: Date.now(), until: Date.now() + (maxWaitMs || jqMaxWait(prio)), tries: 0, resolve, reject, seq: JQ.seq++});
    jqPump();
  });
}
function jqStat(p) { return JQ.stats.byPrio[p] ||= {n: 0, ok: 0, limited: 0, timeouts: 0, waitMsSum: 0, waitMsMax: 0, upMsSum: 0}; }
const jqAll = (it, fn) => { fn(it); for (const x of it.extra) fn(x); };
function jqPump() {
  clearTimeout(JQ.timer); JQ.timer = null;
  const t = Date.now();
  // An expired request is removed here, BEFORE it can be sent: it is never sent late (and the queue only fetches quotes
  // and unsigned transactions; nothing is signed or submitted here, so no request can execute a trade by itself).
  for (const it of [...JQ.q]) if (t > it.until) { JQ.q.splice(JQ.q.indexOf(it), 1); JQ.stats.timeouts++; jqStat(it.prio).timeouts++; jqKs(it.kind).expiredUnsent++; jqAll(it, x => x.reject(Object.assign(new Error('queue timeout'), {status: 503}))); }
  if (!JQ.q.length) return;
  JQ.q.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  const head = JQ.q[0];
  // during a rate-limit pause only an emergency exit may go, and only after a short wait
  // Dec 3 8:40 PM (FLOAT sell: 4 s from trigger to quote): every sell step (priority 1-3) now waits at most 0.3-0.6 s of a
  // rate-limit pause, not the full pause (up to 5 s). Sells are rare, so this adds almost no load; the bot retries a refusal itself.
  const pauseLeft = JQ.backoffUntil - t, gate = head.prio <= 3 ? Math.min(pauseLeft, head.at + (head.prio === 1 ? 300 : 600) - t) : pauseLeft;
  const wait = Math.max(gate, JQ.lastAt + JQ_GAP - t);
  // one of the parallel slots is kept free for protective sells (priority 1-3)
  if (JQ.active >= JQ_CONC || (JQ_CONC > 1 && head.prio > 3 && JQ.active >= JQ_CONC - 1)) return; // a finishing request pumps again
  if (wait > 0) { JQ.timer = setTimeout(jqPump, Math.max(5, Math.min(wait, Math.min(...JQ.q.map(x => x.until)) - t + 1))); return; } // wake for the next send or the next expiry
  JQ.q.shift(); JQ.active++; JQ.lastAt = t; head.tries++;
  const st = jqStat(head.prio), ks = jqKs(head.kind), waited = t - head.at, t1 = Date.now(); ks.attempts++;
  const keyed = JUP_KEY && !JUP_KEY_BAD;
  fetch((keyed ? JUP_KEYED : JUP) + head.path, {method: head.method, body: head.body, headers: {accept: 'application/json', ...(keyed ? {'x-api-key': JUP_KEY} : {}), ...(head.body ? {'content-type': 'application/json'} : {})}, signal: AbortSignal.timeout(Math.max(3000, Math.min(15000, head.until - Date.now() + 5000)))})
    .then(async r => {
      const text = await r.text();
      if (keyed && (r.status === 401 || r.status === 403)) { JUP_KEY_BAD = true; say('[jupiter] the API key was refused (HTTP ' + r.status + '); back to the public lite-api'); if (Date.now() < head.until) { JQ.q.push(head); return; } }
      if (r.status === 429) {
        JQ.stats.limited++; st.limited++; ks.attempts429++;
        JQ.backoffMs = Math.min(5e3, JQ.backoffMs ? JQ.backoffMs * 2 : 1000); JQ.backoffUntil = Date.now() + JQ.backoffMs; // short: prices and sells can't wait long
        if (head.tries < (head.prio <= 3 ? 4 : 2) && Date.now() < head.until) { JQ.q.push(head); return; } // back in line, keeps its priority
        ks.refusedFinal++;
      } else if (r.ok) { JQ.backoffMs = 0; ks.ok++; } else ks.errors++;
      st.n++; if (r.ok) st.ok++; st.waitMsSum += waited; st.waitMsMax = Math.max(st.waitMsMax, waited); st.upMsSum += Date.now() - t1;
      ks.waitMsSum += waited; ks.waitMsMax = Math.max(ks.waitMsMax, waited);
      jqAll(head, x => x.resolve({status: r.status, text, waitedMs: waited, upMs: Date.now() - t1, tries: head.tries, backoffMs: JQ.backoffMs}));
    })
    .catch(e => { JQ.stats.errors++; st.n++; ks.errors++; jqAll(head, x => x.reject(e)); })
    .finally(() => { JQ.active--; jqPump(); });
}
// a plain fetch-like helper for the server's own Jupiter calls (feeds, wallet snapshot)
async function jupFetch(path, prio, label) { const r = await jupQueued(path, {prio, label}); return {ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.text)}; }
setInterval(() => { try { fs.writeFileSync(`${branchDir('audit-data')}/jupiter-queue.json`, JSON.stringify({at: Date.now(), queued: JQ.q.length, queuedByPrio: JQ.q.reduce((a, x) => (a[x.prio] = (a[x.prio] || 0) + 1, a), {}), active: JQ.active, backoffMs: JQ.backoffMs, gapMs: JQ_GAP, concurrency: JQ_CONC, ...JQ.stats})); } catch (e) {} }, 60e3);

// ---- Shared candle feed (Dec 3, master assignment #8) ----
// One server-wide GeckoTerminal downloader for every coin's hourly, daily and 5-minute candles. Bots and the watch list
// ask for a coin's candles; the feed downloads each chart ONCE, caches it, refreshes open positions first, spreads the
// downloads (one request every 2.5 s, about 24 a minute, under GeckoTerminal's free limit) and backs off on 429.
// Each answer says how old the data is, how many candles there are and whether the last one is still forming.
// Missing data is returned as missing (never as zero or as a bad reading).
const GTB = 'https://api.geckoterminal.com/api/v2/networks/solana';
const CF = {}; // mint -> {mint, pool, prio, wantAt, h1:{rows,at}, d1, m5, err, tries}
const CF_STATS = {since: Date.now(), requests: 0, ok: 0, limited: 0, errors: 0, byKind: {}};
let cfBackoffUntil = 0, cfBackoffMs = 0, cfBusy = false;
function cfWant(mint, pool, prio, needM5) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint || '')) return null;
  const c = CF[mint] ||= {mint, pool: null, prio: 9, wantAt: 0};
  if (pool && !c.pool) c.pool = pool;
  c.prio = Math.min(c.wantAt > Date.now() - 10 * 60e3 ? c.prio : 9, prio); c.wantAt = Date.now(); if (needM5) c.needM5 = true;
  return c;
}
const CF_MAX = {1: [15, 180], 3: [20, 240], 5: [30, 360], 7: [45, 720], 9: [90, 1440]}; // prio -> [hourly, daily] max age in min
function cfNext() {
  const t = Date.now(), jobs = [];
  for (const c of Object.values(CF)) {
    if (t - c.wantAt > 2 * 3.6e6) continue; // nobody asked for 2 h: not refreshed
    if (c.retryAt && t < c.retryAt) continue;
    const [mh, md] = CF_MAX[c.prio] || CF_MAX[9];
    if (!c.pool) { jobs.push({c, kind: 'pool', score: c.prio * 10}); continue; }
    if (!c.h1 || t - c.h1.at > mh * 60e3) jobs.push({c, kind: 'h1', score: c.prio * 10 + 1 + (c.h1 ? 0 : -5)});
    if (!c.d1 || t - c.d1.at > md * 60e3) jobs.push({c, kind: 'd1', score: c.prio * 10 + 2 + (c.d1 ? 0 : -5)});
    if (c.needM5 && (!c.m5 || t - c.m5.at > 30 * 60e3)) jobs.push({c, kind: 'm5', score: c.prio * 10 + 3});
  }
  jobs.sort((a, b) => a.score - b.score);
  return jobs[0] || null;
}
async function cfTick() {
  if (cfBusy || Date.now() < cfBackoffUntil || exitBusy()) return;
  const j = cfNext(); if (!j) return;
  cfBusy = true; const c = j.c, k = CF_STATS.byKind[j.kind] ||= {n: 0, ok: 0};
  try {
    CF_STATS.requests++; k.n++;
    const url = j.kind === 'pool' ? `${GTB}/tokens/${c.mint}/pools?page=1`
      : `${GTB}/pools/${c.pool}/ohlcv/${j.kind === 'h1' ? 'hour' : j.kind === 'd1' ? 'day' : 'minute'}?aggregate=${j.kind === 'm5' ? 5 : 1}&limit=${j.kind === 'h1' ? 168 : j.kind === 'd1' ? 180 : 300}&currency=usd&token=base`;
    const r = await fetch(url, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(15000)});
    if (r.status === 429) { CF_STATS.limited++; cfBackoffMs = Math.min(5 * 60e3, cfBackoffMs ? cfBackoffMs * 2 : 30e3); cfBackoffUntil = Date.now() + cfBackoffMs; return; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json(); cfBackoffMs = 0; CF_STATS.ok++; k.ok++;
    if (j.kind === 'pool') { c.pool = d?.data?.[0]?.attributes?.address || null; if (!c.pool) { c.err = 'no pool found'; c.retryAt = Date.now() + 30 * 60e3; } return; }
    const rows = (d?.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, cl, v]) => ({t: t * 1000, o: +o, h: +h, l: +l, c: +cl, v: +v})).sort((a, b) => a.t - b.t);
    c[j.kind] = {rows, at: Date.now(), pool: c.pool}; c.err = null; c.tries = 0;
  } catch (e) { CF_STATS.errors++; c.err = String(e.message).slice(0, 80); c.tries = (c.tries || 0) + 1; c.retryAt = Date.now() + Math.min(30, 2 ** c.tries) * 60e3; }
  finally { cfBusy = false; }
}
setInterval(() => cfTick().catch(() => {}), 2500);
// MB-53 (Dec 3): GeckoTerminal refuses most requests from this server. A free GitHub Actions job (candles.yml) downloads
// the candles this server asks for and publishes them; the server reads that file every 3 min and uses whichever copy
// of each chart is newer. The server's own downloads keep running as before.
setInterval(() => { try { const t = Date.now(), cs = Object.values(CF).filter(c => t - c.wantAt < 2 * 3.6e6);
  fs.writeFileSync(`${branchDir('audit-data')}/candle-wants.json`, JSON.stringify({at: t, coins: cs.map(c => ({mint: c.mint, pool: c.pool, prio: c.prio, hourlyAgeMin: c.h1 ? Math.round((t - c.h1.at) / 6e4) : null, dailyAgeMin: c.d1 ? Math.round((t - c.d1.at) / 6e4) : null}))})); } catch (e) {} }, 60e3);
const RELAY = {reads: 0, ok: 0, used: 0, at: 0, fileAt: 0};
async function readRelay() {
  RELAY.reads++;
  try {
    const r = await fetch('https://raw.githubusercontent.com/claytonscoot/Memebot/candle-data/candles.json?t=' + Date.now(), {signal: AbortSignal.timeout(20000)});
    if (!r.ok) return; const d = await r.json(); RELAY.ok++; RELAY.at = Date.now(); RELAY.fileAt = d.at || 0;
    for (const [m, x] of Object.entries(d.coins || {})) {
      const c = CF[m]; if (!c) continue;
      if (x.pool && !c.pool) c.pool = x.pool;
      for (const k of ['h1', 'd1']) if (x[k]?.rows?.length && (!c[k] || x[k].at > c[k].at)) { c[k] = {rows: x[k].rows, at: x[k].at, pool: x.pool, src: 'relay'}; RELAY.used++; }
    }
  } catch (e) {}
}
setTimeout(readRelay, 20e3); setInterval(readRelay, 3 * 60e3);
// dbo-live-v1 (owner Dec 11 5:47 PM CT "Activate that now" + "Yes" to real money for the daily breakout strategy on Solana):
// the breakout scan runs in GitHub Actions (GeckoTerminal refuses this server) and publishes dbo-signals-solana.json. Every
// 3 min the server reads it and gives each valid signal its own bot (dbo-data/<mint8>-config.json, kind 'dbo'), at most
// DBO_MAX at once. A signal is skipped when another bot already holds that coin. Expired signals' bots are removed once they
// hold nothing. Env DBO=off stops new breakout bots (ones holding a trade keep running).
const DBO_ON = process.env.DBO !== 'off', DBO_MAX = Number(process.env.DBO_MAX || 5), DBO = {reads: 0, ok: 0, at: 0, fileAt: 0, err: null, signals: [], made: 0};
async function readDbo() {
  if (!started) return; DBO.reads++;
  if (DBO_ON) try {
    const r = await fetch('https://raw.githubusercontent.com/claytonscoot/Memebot/dbo-data-solana/dbo-signals-solana.json?t=' + Date.now(), {signal: AbortSignal.timeout(20000)});
    if (!r.ok) DBO.err = 'HTTP ' + r.status;
    else { const d = await r.json(); DBO.ok++; DBO.at = now(); DBO.fileAt = d.at || 0; DBO.err = null;
      DBO.signals = (Array.isArray(d.signals) ? d.signals : []).filter(x => x && typeof x.mint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x.mint) && [x.closeAt, x.maxEntry, x.stopPx].every(Number.isFinite) && x.stopPx > 0 && x.stopPx < x.maxEntry); }
  } catch (e) { DBO.err = String(e.message).slice(0, 80); }
  try { dboSync(); } catch (e) { say('[dbo] sync failed: ' + String(e.message).slice(0, 120)); }
  try { fs.writeFileSync(`${branchDir('audit-data')}/dbo-live.json`, JSON.stringify({at: now(), on: DBO_ON, ...DBO})); } catch (e) {}
}
function dboSync() {
  const dir = branchDir('dbo-data'), t = now(), stOf = key => { try { return JSON.parse(fs.readFileSync(`${dir}/${key}.json`, 'utf8')); } catch (e) { return {}; } };
  const busy = st => !!(st.pos || st.pendingTx || st.exitPending || st.waiting === 'Buying');
  let changed = false;
  // expired signals: remove the bot once it holds nothing (its state file is kept)
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('-config.json'))) {
    const key = f.replace('-config.json', ''); let c = null; try { c = JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8')); } catch (e) {}
    if (c?.dbo && t < c.dbo.validUntil && DBO_ON) continue;
    if (busy(stOf(key))) continue;
    try { fs.unlinkSync(`${dir}/${f}`); } catch (e) {} if (kv) (kv.del('f:dbo-data/' + f).catch(() => {}), kv.del('z:dbo-data/' + f).catch(() => {})); delete cache['dbo-data/' + f];
    changed = true; say(`[dbo] ${c?.coinName || key}: breakout signal ${DBO_ON ? 'expired' : 'off'}, bot removed`);
  }
  if (DBO_ON) {
    // coins another bot holds right now: no breakout bot for them (one seller per coin)
    const held = new Set(); for (const v of Object.values(stateFiles())) if (v?.pos && v.cfg?.contract && v.cfg?.kind !== 'dbo') held.add(v.cfg.contract);
    const sigs = DBO.signals.map(x => ({...x, validUntil: Number.isFinite(x.validUntil) ? x.validUntil : x.closeAt + 12 * 3.6e6})).filter(x => t < x.validUntil).sort((a, b) => b.closeAt - a.closeAt);
    for (const x of sigs) {
      if (NEVER_MINTS.has(x.mint) || BANNED.has(x.mint) || held.has(x.mint)) continue;
      const key = x.mint.slice(0, 8), f = `${dir}/${key}-config.json`; let cur = null; try { cur = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
      if (cur?.dbo?.closeAt === x.closeAt) continue;
      if (cur && busy(stOf(key))) continue; // a trade in progress keeps its own signal
      if (!cur && fs.readdirSync(dir).filter(n => n.endsWith('-config.json')).length >= DBO_MAX) { say(`[dbo] ${x.sym || key}: ${DBO_MAX} breakout bots already running, signal skipped`); continue; }
      fs.writeFileSync(f, JSON.stringify({
        _note: `DAILY BREAKOUT (dbo-live-v1, owner Dec 11 5:47 PM CT): signal from the daily close ${new Date(x.closeAt).toISOString().slice(0, 16)} UTC. Real money, normal confidence sizing, one buy.`,
        _startedAt: t, coinName: String(x.sym || key).slice(0, 24), contract: x.mint, pool: '', kind: 'dbo',
        dbo: {closeAt: x.closeAt, validUntil: x.validUntil, close: x.close, maxEntry: x.maxEntry, stopPx: x.stopPx, stopPct: x.stopPct ?? null, tpAll: x.tpAll ?? 0.30, beAt: x.beAt ?? 0.15, be: x.be ?? 0.015, mcM: x.mcM ?? null},
        budget: 25, buySize: 25, takeProfitPct: 30, stopLossPct: 25, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, trailStartPct: 0, trailPct: 20,
        maxSlippagePct: 2, maxPriceImpactPct: 3, buySlippagePct: 1.5, dailyLossLimit: 8, totalLossLimit: 25, maxBuysPerDay: 4,
        minLiquidity: 50000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''}, null, 1));
      changed = true; DBO.made++; say(`[dbo] ${x.sym || key}: breakout signal (daily close ${new Date(x.closeAt - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ')} CT), bot started; buys at or under ${x.maxEntry} until ${new Date(x.validUntil - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ')} CT`);
    }
  }
  try { fs.writeFileSync(`${dir}/active.json`, JSON.stringify(fs.readdirSync(dir).filter(n => n.endsWith('-config.json')).map(n => { const c = JSON.parse(fs.readFileSync(`${dir}/${n}`, 'utf8')); return {key: n.replace('-config.json', ''), mint: c.contract, symbol: c.coinName, validUntil: c.dbo?.validUntil ?? null}; }))); } catch (e) {}
  if (changed) reconcile();
}
setTimeout(() => readDbo().catch(() => {}), 60e3); setInterval(() => readDbo().catch(() => {}), 3 * 60e3);
const CF_SPAN = {h1: 3.6e6, d1: 864e5, m5: 3e5};
function cfAnswer(mint) {
  const c = CF[mint]; if (!c) return {mint, missing: true};
  const t = Date.now(), part = k => { const x = c[k]; if (!x) return null; const last = x.rows[x.rows.length - 1];
    return {rows: x.rows, n: x.rows.length, ageMin: Math.round((t - x.at) / 6e4), lastForming: !!last && last.t + CF_SPAN[k] > x.at}; };
  return {mint, pool: c.pool, err: c.err || null, h1: part('h1'), d1: part('d1'), m5: part('m5')};
}
setInterval(() => { try { const t = Date.now(), cs = Object.values(CF).filter(c => t - c.wantAt < 2 * 3.6e6);
  fs.writeFileSync(`${branchDir('audit-data')}/candle-feed.json`, JSON.stringify({at: t, coins: cs.length, withHourly: cs.filter(c => c.h1).length, withDaily: cs.filter(c => c.d1).length,
    staleHourly: cs.filter(c => c.h1 && t - c.h1.at > (CF_MAX[c.prio] || CF_MAX[9])[0] * 60e3).length, missing: cs.filter(c => !c.h1 || !c.d1).map(c => ({mint: c.mint, err: c.err || 'not loaded yet'})), backoffMs: cfBackoffMs, relay: typeof RELAY === 'undefined' ? null : RELAY, ...CF_STATS})); } catch (e) {} }, 60e3);

// ---- shared price feed ----
let prices = {}, priceAt = 0, priceAtMs = {}, mints = new Set();
async function priceLoop() {
  for (;;) {
    try {
      const all = [SOL, ...mints], got = {};
      for (let i = 0; i < all.length; i += 50) {
        const r = await jupFetch(`/price/v3?ids=${all.slice(i, i + 50).join(',')}`, 4, 'price feed');
        if (r.ok) Object.assign(got, await r.json());
      }
      // Dec 3: keep each coin's last price on its own clock. Jupiter sometimes leaves a coin out of one answer, and
      // replacing the whole list made that bot blind ("No price from Jupiter", LEAN missed a minute+ while holding).
      if (got[SOL]) { priceAt = now(); for (const [m, v] of Object.entries(got)) if (v?.usdPrice) { prices[m] = v; priceAtMs[m] = priceAt; } }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 5000)); // Dec 3 4 PM: was 3 s; Jupiter refused ~80% of calls, DexScreener (below) fills gaps
  }
}
// Dec 3 4:10 PM CT: second, free price source. Jupiter refused ~80% of the server's requests at 4 PM, so prices aged
// up to 15 s. DexScreener (separate service, 300 calls/min free) is read every 4 s; a bot gets Jupiter's price when it
// is under 10 s old, otherwise DexScreener's (under 15 s old), otherwise Jupiter's up to 45 s as before.
const dsTx = {}; // dem-v1: DexScreener txns/volume per mint (research only)
let dsPrices = {}, dsAtMs = {}, dsStats = {calls: 0, ok: 0, fail: 0}, dsPool = {}, dsCheck = {}, dsBadUntil = {}, dsUsed = {};
const hot = {}, hotStats = {reads: 0, ok: 0, fail: 0, served: 0, since: Date.now()};
async function dexLoop() {
  for (;;) {
    try {
      const all = [SOL, ...mints];
      for (let i = 0; i < all.length; i += 30) {
        dsStats.calls++;
        const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${all.slice(i, i + 30).join(',')}`, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(8000)});
        if (!r.ok) { dsStats.fail++; continue; }
        dsStats.ok++;
        dexApply(await r.json());
      }
    } catch (e) { dsStats.fail++; }
    await new Promise(r => setTimeout(r, 4000));
  }
}
function dexApply(arr) {
        const best = {};
        // exact contract only (the pool's BASE token must be our mint), deepest pool with $10K+ liquidity
        for (const p of Array.isArray(arr) ? arr : []) { const m = p?.baseToken?.address, px = Number(p?.priceUsd), liq = Number(p?.liquidity?.usd) || 0;
          if (p?.chainId === 'solana' && m && px > 0 && liq >= 10000 && (!best[m] || liq > best[m].liq)) best[m] = {px, liq, pool: p.pairAddress, dex: p.dexId, quote: p.quoteToken?.symbol, tx: {txns: p.txns || null, volume: p.volume || null, liq: Math.round(liq), mcap: p.marketCap ?? null}}; }
        const t = now();
        for (const [m, b] of Object.entries(best)) {
          dsPrices[m] = b.px; dsAtMs[m] = t; dsPool[m] = {pool: b.pool, dex: b.dex, liq: Math.round(b.liq), quote: b.quote}; dsTx[m] = {...b.tx, pool: b.pool, at: t}; // dem-v1 research snapshot
          // Check against Jupiter when Jupiter has a price under 20 s old: record the gap; over 3% = don't use the
          // backup for that coin for 10 min (it may be the wrong pool or a thin one).
          if (prices[m]?.usdPrice && t - (priceAtMs[m] || 0) < 20e3) {
            const dev = (b.px / prices[m].usdPrice - 1) * 100, c = dsCheck[m] ||= {n: 0, maxAbs: 0, sumAbs: 0, over3: 0};
            c.n++; c.sumAbs += Math.abs(dev); c.maxAbs = Math.max(c.maxAbs, Math.abs(dev)); c.last = Math.round(dev * 100) / 100;
            if (Math.abs(dev) > 3) { c.over3++; dsBadUntil[m] = t + 10 * 60e3; }
          }
        }
}
dexLoop();
async function hotLoop() {
  for (;;) {
    const t = now(), list = Object.keys(hot).filter(m => hot[m] > t).slice(0, 30);
    for (const m of Object.keys(hot)) if (hot[m] <= t) delete hot[m];
    if (list.length) {
      hotStats.reads++;
      try { const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${list.join(',')}`, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(4000)});
        if (r.ok) { hotStats.ok++; dexApply(await r.json()); } else hotStats.fail++; } catch (e) { hotStats.fail++; }
    }
    await new Promise(r => setTimeout(r, 1500));
  }
}
hotLoop();
// What the dashboard and the report read: per coin, which pool the backup price comes from and how far it was from
// Jupiter's price. A market price is NOT a sale price: every sell still gets its own executable Jupiter quote.
setInterval(() => { try { const t = now(); fs.writeFileSync(`${branchDir('audit-data')}/price-sources.json`, JSON.stringify({at: t, dex: dsStats, hot: {...hotStats, coins: Object.keys(hot).length},
  coins: Object.fromEntries([SOL, ...mints].map(m => [m, {jupiterAgeS: priceAtMs[m] ? Math.round((t - priceAtMs[m]) / 1000) : null, dexAgeS: dsAtMs[m] ? Math.round((t - dsAtMs[m]) / 1000) : null,
    pool: dsPool[m] || null, vsJupiter: dsCheck[m] ? {n: dsCheck[m].n, avgAbsPct: +(dsCheck[m].sumAbs / dsCheck[m].n).toFixed(2), maxAbsPct: +dsCheck[m].maxAbs.toFixed(2), over3: dsCheck[m].over3, lastPct: dsCheck[m].last} : null,
    backupOff: dsBadUntil[m] > t, servedFromBackup: dsUsed[m] || 0}]))})); } catch (e) {} }, 60e3);
// Adaptive protective monitoring (owner OK, Dec 3 7:51 PM CT): bots holding a trade near its stop or with a profit lock
// armed mark their coin "hot" (/prices?hot=1). Hot coins get a DexScreener read every 1.5 s, and the FRESHER of the two
// valid prices is used, so a fast drop through a stop is seen in ~2 s instead of up to 5-10 s (PQC, 6:24 PM: 3.4% in one
// 5-s step). The backup still has to pass the mint/pool/$10K/3%-vs-Jupiter checks. Sells always use a fresh Jupiter quote.
function bestPrice(m) {
  const t = now(), ja = t - (priceAtMs[m] || 0), da = t - (dsAtMs[m] || 0);
  if (hot[m] > t && dsPrices[m] && da < 4e3 && !(dsBadUntil[m] > t) && (!prices[m] || dsAtMs[m] > (priceAtMs[m] || 0))) { hotStats.served++; dsUsed[m] = (dsUsed[m] || 0) + 1; return {usdPrice: dsPrices[m], at: dsAtMs[m], src: 'dexscreener-fast', pool: dsPool[m]?.pool, poolLiq: dsPool[m]?.liq}; }
  if (prices[m] && ja < 10e3) return {...prices[m], at: priceAtMs[m], src: 'jupiter'};
  if (dsPrices[m] && da < 15e3 && !(dsBadUntil[m] > t)) { dsUsed[m] = (dsUsed[m] || 0) + 1; return {usdPrice: dsPrices[m], at: dsAtMs[m], src: 'dexscreener', pool: dsPool[m]?.pool, poolLiq: dsPool[m]?.liq}; }
  if (prices[m] && ja < 45e3) return {...prices[m], at: priceAtMs[m], src: 'jupiter'};
  return null;
}

// ---- shared coin-info feed (Dec 3): ~30 bots each asking Jupiter for coin info got "too many requests", so bots
// (LEAN etc.) went blind: no rug data, no confidence, no adds. Now one call every 15 s covers every coin (50 per call). ----
let infos = {}, infoAtMs = {};
async function infoLoop() {
  for (;;) {
    const all = [...mints];
    for (let i = 0; i < all.length; i += 50) {
      try {
        const r = await jupFetch(`/tokens/v2/search?query=${all.slice(i, i + 50).join(',')}`, 5, 'info feed');
        if (r.ok) { const j = await r.json(); for (const t of Array.isArray(j) ? j : []) { const id = t.id || t.address; if (id) { infos[id] = t; infoAtMs[id] = now(); } } }
      } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
    }
    await new Promise(r => setTimeout(r, 15000));
  }
}
infoLoop();
// dem-v1 inventory (Dec 4): which fields the free providers actually send right now, counted over the live records.
function fieldInventory() {
  const cnt = {}, add = k => { cnt[k] = (cnt[k] || 0) + 1; }; let n = 0, nd = 0;
  for (const [m, t] of Object.entries(infos)) { if (now() - (infoAtMs[m] || 0) > 120e3) continue; n++;
    for (const [k, v] of Object.entries(t)) { if (v != null && typeof v !== 'object') add('jup.' + k); else if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k2, v2] of Object.entries(v)) if (v2 != null && typeof v2 !== 'object') add('jup.' + k + '.' + k2); }
    const d = dsTx[m]; if (d && now() - d.at < 60e3) { nd++; for (const g of ['txns', 'volume', 'priceChange']) for (const [w, v] of Object.entries(d[g] || {})) if (v && typeof v === 'object') for (const k3 of Object.keys(v)) add('ds.' + g + '.' + w + '.' + k3); else add('ds.' + g + '.' + w); } }
  return {v: 'dem-v1', jupiterRecords: n, dexscreenerRecords: nd, fields: Object.fromEntries(Object.entries(cnt).sort())};
}

// ---- bots ----
const bots = new Map(); // id -> {proc, cfgText, coin}
const restarting = new Set();
const stopping = new Map();
const fills = {}; // mint -> last 10 fills (MB-54) // id -> promise: a bot's old thread must be fully stopped before a new one starts (review A)
function startBot(c) {
  const old = bots.get(c.id);
  if (old?.proc) { // never two copies of one bot (it double-bought Jellykit at 23:22): wait for the old thread to end
    const pr = old.proc; old.proc = null; restarting.add(c.id);
    const done = Promise.race([pr.terminate().catch(() => {}), new Promise(r => setTimeout(r, 10e3))]);
    stopping.set(c.id, done); done.then(() => { stopping.delete(c.id); restarting.delete(c.id); startBot(c); });
    return;
  }
  if (stopping.has(c.id)) return;
  const cfgText = fs.readFileSync(c.cfg, 'utf8'), mint = JSON.parse(cfgText).contract;
  mints.add(mint);
  const dir = branchDir(c.branch);
  // Each bot runs as a thread inside this one process (separate processes ran out of memory on the $7 plan).
  // The wallet key was already unlocked once at startup; bots get the unlocked key, not the slow passphrase step.
  const gen = `${c.id}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`; // ownership generation (fencing)
  const env = {...process.env, CONFIG_FILE: c.cfg, STATE_ROOT: `${ROOT}/.data`, RUN_SECONDS: '0', TICK_MS, PRICE_FEED: `http://127.0.0.1:${PORT}/prices`, JUP_QUEUE: `http://127.0.0.1:${PORT}/jupq`, CANDLE_FEED: `http://127.0.0.1:${PORT}/candles`, FILL_FEED: `http://127.0.0.1:${PORT}/fill`, INFO_FEED: `http://127.0.0.1:${PORT}/info`, WALLET_FEED: `http://127.0.0.1:${PORT}/wallet-feed`, GH_TOKEN: '', KV_URL: '',
    LEASE_FILE: kv ? LEASE_FILE : '', OWNER_TOKEN: ME, FENCE_URL: `http://127.0.0.1:${PORT}/own`, FENCE_GEN: gen, FENCE_ID: c.id};
  if (unlockedKey) env.BOT_PRIVATE_KEY = unlockedKey;
  const proc = new Worker(`${ROOT}/bot/steady.mjs`, {argv: [`${dir}/${c.file}`], env, stdout: true, stderr: true, resourceLimits: {maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 4}}); // mem-trim (Dec 5 12:10 AM CT): young space 10 -> 4 MB; each thread kept ~11 MB of unused heap (35 total vs 24 used). MB-50: each thread reserved ~55 MB of heap but used ~22 MB (memory.json 9:38 PM); a 10 MB young generation (V8 default can grow to ~48 MB) keeps that reserve small
  proc.stdout.on('data', d => String(d).trim().split('\n').forEach(l => say(`[${c.id}] ${l}`)));
  proc.stderr.on('data', d => say(`[${c.id}] ERR ${String(d).trim().slice(0, 300)}`));
  proc.on('error', e => say(`[${c.id}] ERR ${String(e?.message || e).slice(0, 300)}`));
  proc.on('exit', code => { say(`[${c.id}] stopped (${code})`); const b = bots.get(c.id); if (b && b.proc === proc) b.proc = null; });
  bots.set(c.id, {proc, cfgText, c, gen});
  say(`[${c.id}] started`);
}
function stopBot(id) { const b = bots.get(id); if (b?.proc) { const pr = b.proc; stopping.set(id, Promise.race([pr.terminate().catch(() => {}), new Promise(r => setTimeout(r, 10e3))]).then(() => stopping.delete(id))); } bots.delete(id); }
let memSaidAt = 0;
// Dec 3 2:37 PM CT: Render killed the server for going over 2 GB. Every deploy started all ~32 bot threads in the
// same second and each loaded its history/candles at once (spikes of 2.0-2.1 GB, steady state ~1.4-1.6 GB).
// Now bots start one at a time, 2.5 s apart: bots holding a trade first, then the owner's bots, then the rest.
const startQ = []; let startPumping = false;
function queueStart(c, rank) {
  if (startQ.some(x => x.id === c.id)) return;
  c._rank = rank; const i = startQ.findIndex(x => x._rank > rank);
  if (i === -1) startQ.push(c); else startQ.splice(i, 0, c);
  if (!startPumping) pumpStart();
}
// MB-50: every restart climbed to the 2 GB limit within ~90 s while all 32 bots started (OOM 9:28 and 9:30 PM CT).
// Bots holding a trade and the owner's bots start first, 2.5 s apart. Idle screener/rotating bots start only while the
// whole process is under MEM.startMax, 6 s apart, so memory can settle between them.
// v2 (ChatGPT 10:33 PM): MiB of process RSS against the 2,048 MiB container, restrict/resume hysteresis, early escalation
// when memory climbs fast, gradual one-level-at-a-time resume (bot/resource.mjs).
const MEM = {...RES.fresh(Date.now()), slope: 0, projected: 0, events: []};
const rssMiB = () => RES.mib(process.memoryUsage().rss);
const isIdleKind = id => /^(auto|bounce)-/.test(id);
const runningIdle = () => [...bots.entries()].filter(([id, b]) => isIdleKind(id) && b.proc).length;
// Level 0: idle bots start under the start limit. Level 1: only to refill a slot freed by a swap or a sale (never above
// the number running when level 1 began: MEM.idleCap). Level 2+: no idle bot starts.
function pumpStart() {
  const c = startQ[0]; if (!c) { startPumping = false; return; }
  startPumping = true;
  const crit = c._rank === 0 || !/^(auto|bounce)-/.test(c.id);
  if (!crit && !(MEM.level === 0 ? rssMiB() <= RES.L.start : MEM.level === 1 && runningIdle() < (MEM.idleCap ?? 0))) { setTimeout(pumpStart, 5000); return; }
  startQ.shift();
  if (!bots.get(c.id)?.proc && !restarting.has(c.id) && coinList().some(x => x.id === c.id)) startBot(c);
  setTimeout(pumpStart, crit ? 2500 : 6000);
}
// Memory relief and load shedding (MB-50, Dec 3 9:35 PM CT). Levels by whole-process memory (limit 2 GiB):
//   0 normal | 1 >= 1.45 GB: no new idle bots, no promotions | 2 >= 1.7 GB: also stop ONE idle screener/rotating bot every
//   5 s (no trade, not buying; its learning is kept) | 3 >= 1.85 GB: also NEW BUYS WAIT in every bot (technical safety,
//   not a cooldown). Sells, stops and open-trade monitoring are never shed. The level is sent to every bot thread.
const holdingOf = b => { try { const o = JSON.parse(fs.readFileSync(`${ROOT}/.data/${b.c.branch}/${b.c.file}`, 'utf8')); return !!o.pos || o.waiting === 'Buying'; } catch (e) { return true; } };
setInterval(() => {
  // Container-aware (ChatGPT 11:09 PM #5): the level follows whichever is higher, process RSS or the container's working
  // set (cgroup), since Render enforces the container limit. Both are recorded.
  const rv = rssMiB(), C = RES.container(); MEM.container = C;
  const cw = C?.workingSetMiB ?? 0, v = Math.max(rv, cw), src = cw > rv ? 'container working set' : 'process RSS';
  const t = Date.now(), r = RES.step(MEM, v, t, src, {noPredict: process.uptime() < 600}), was = MEM.level;
  Object.assign(MEM, r);
  if (r.note) { say(`[memory] ${r.note}`); MEM.events.push({at: t, from: was, to: r.level, mib: Math.round(v), rssMib: Math.round(rv), containerMib: C ? Math.round(cw) : null, reason: r.reason, note: r.note}); MEM.events = MEM.events.slice(-30); }
  const lv = MEM.level;
  if (lv === 0) MEM.idleCap = null; else MEM.idleCap = Math.min(MEM.idleCap ?? runningIdle(), lv >= 2 ? runningIdle() : Infinity);
  try { PRIO.postMessage({type: 'mem', level: lv, rss: v * 1048576}); } catch (e) {}
  if (lv < 2) return;
  for (const [id, b] of bots) {
    if (!/^(auto|bounce)-/.test(id) || !b.proc || holdingOf(b)) continue;
    say(`[memory] ${v.toFixed(0)} MiB in use (level ${lv}): pausing idle bot ${id} (no open trade; its learning is kept)`);
    MEM.paused = (MEM.paused || 0) + 1; stopBot(id); return;
  }
}, 5e3);
// MB-50 measurement, once a minute (audit-data/memory.json). Units: MiB (1,048,576 bytes). rss = the whole server process
// including every bot thread; Render's container graph reads somewhat higher. Also: CPU, event-loop delay and GC (server
// and every bot thread), headroom, growth, level changes, restarts and the 24 h peak (both kept across restarts in KV).
const PM = perfMeter(); let cpuPrev = process.cpuUsage(), cpuAt = Date.now();
const restartsFile = () => `${branchDir('audit-data')}/restarts.json`;
let RST = null; // loaded on the first measurement, after the data folders exist (kept in KV across restarts)
const loadRst = () => { let r = {starts: [], peaks: []}; try { r = JSON.parse(fs.readFileSync(restartsFile(), 'utf8')); } catch (e) {} const t = Date.now(), st = t - process.uptime() * 1000; r.starts = (r.starts || []).filter(x => t - x < 7 * 864e5); if (!r.starts.some(x => Math.abs(x - st) < 120e3)) r.starts.push(st); r.starts = r.starts.slice(-100); r.peaks = (r.peaks || []).filter(p => t - p.at < 864e5); return r; };
setInterval(async () => {
  if (!RST) RST = loadRst();
  try { const pm = process.memoryUsage(), per = [], t = Date.now(), mb = v => +(v / 1048576).toFixed(1);
    for (const [id, b] of bots) { if (!b.proc?.getHeapStatistics) continue; try { const h = await b.proc.getHeapStatistics(); let elu = null; try { elu = +b.proc.performance.eventLoopUtilization().utilization.toFixed(3); } catch (e) {} const pf = PERF.get(`${ROOT}/.data/${b.c.branch}/${b.c.file}`) || PERF.get(`${branchDir(b.c.branch)}/${b.c.file}`); per.push({id, usedMb: mb(h.used_heap_size), totalMb: mb(h.total_heap_size), externalMb: mb(h.external_memory || 0), busy: pf?.busy ?? elu, loopP99Ms: pf?.loopP99Ms ?? null, loopMaxMs: pf?.loopMaxMs ?? null, gcMs: pf?.gcMs ?? null, gcMaxMs: pf?.gcMaxMs ?? null, gcCount: pf?.gcCount ?? null}); } catch (e) {} }
    per.sort((a, b) => b.totalMb - a.totalMb);
    const cpu = process.cpuUsage(cpuPrev), cpuSec = (cpu.user + cpu.system) / 1e6, dt = (t - cpuAt) / 1e3; cpuPrev = process.cpuUsage(); cpuAt = t;
    const rss = mb(pm.rss); RST.peaks.push({at: t, mib: Math.round(MEM.peak)}); RST.peaks = RST.peaks.filter(p => t - p.at < 864e5); if (RST.peaks.length > 1440) RST.peaks = RST.peaks.slice(-1440);
    { const up = process.uptime() / 60, mk = RST.marks || (RST.marks = []), st0 = Math.round(t - process.uptime() * 1000); // memory at 1/15/30/60/120/240 min after each restart (ChatGPT #3)
      for (const m of [1, 15, 30, 60, 120, 240]) if (up >= m && !mk.some(x => Math.abs(x.start - st0) < 120e3 && x.min === m)) mk.push({start: st0, min: m, at: t, rssMib: Math.round(rss), containerMib: MEM.container ? Math.round(MEM.container.workingSetMiB) : null, threadsHeapMib: Math.round(per.reduce((a, x) => a + x.totalMb, 0)), bots: [...bots.values()].filter(b => b.proc).length});
      RST.marks = mk.filter(x => t - x.at < 7 * 864e5).slice(-120); }
    try { fs.writeFileSync(restartsFile(), JSON.stringify(RST)); } catch (e) {}
    // Protective execution health (ChatGPT 11:09 PM #40): computed fresh every minute from the holding bots' own state,
    // so a past failure clears once it recovers. Any reason = PROTECTIVE EXECUTION DEGRADED, with the reason shown.
    const prot = [], holdIds = [];
    for (const b of bots.values()) { let st; try { st = JSON.parse(fs.readFileSync(`${ROOT}/.data/${b.c.branch}/${b.c.file}`, 'utf8')); } catch (e) { continue; } if (!st.pos || st.mode !== 'live') continue;
      holdIds.push(b.c.id); const nm = st.cfg?.coinName || b.c.id;
      if (!b.proc) prot.push(`${nm}: its bot is not running`);
      if (t - (st.updated || 0) > 90e3) prot.push(`${nm}: bot has not checked in for ${Math.round((t - (st.updated || 0)) / 1e3)} s`);
      if (st.priceAt && t - st.priceAt > 90e3) prot.push(`${nm}: price is ${Math.round((t - st.priceAt) / 1e3)} s old`);
      if (st.pendingTx && t - (st.pendingTx.sentAt || t) > 120e3) prot.push(`${nm}: waiting on a ${st.pendingTx.kind} whose outcome is unknown (${Math.round((t - st.pendingTx.sentAt) / 60e3)} min)`);
      { const rl = (st.readyLog || []).filter(r => r.kind === 'sell' && t - r.at < 30 * 60e3).slice(0, 2); // pool v2 (#23): the 10-min sell dry runs
        if (rl.length === 2 && rl.every(r => !r.ok)) prot.push(`${nm}: last 2 sell dry runs failed (${rl[0].stage}: ${String(rl[0].why || '').slice(0, 50)})`);
        if (rl[0] && !rl[0].ok && /none of this coin|unreadable/.test(rl[0].why || '')) prot.push(`${nm}: wallet reconciliation failed (${rl[0].why})`); }
      if (st.cfg?.contract && !bestPrice(st.cfg.contract)) prot.push(`${nm}: no fresh price from Jupiter or the DexScreener backup`);
      if (st.cfg?.contract && OWNERS.size && OWNERS.get(st.cfg.contract) && OWNERS.get(st.cfg.contract) !== b.c.id && !(OWN.conflicts || []).some(c => c.mint === st.cfg.contract)) prot.push(`${nm}: this holding bot is not the coin's sell owner (${OWNERS.get(st.cfg.contract)})`);
      if (st.exitPending && (st.exitPending.fails || 0) >= 2) prot.push(`${nm}: protective sell failed ${st.exitPending.fails} times (${String(st.exitPending.why || '').slice(0, 60)})`);
    }
    for (const c of OWN.conflicts || []) prot.push(`two bots claim the same coin (${c.ids.join(', ')}): only ${c.ids[0]} may sell`);
    const effMiB = Math.max(rss, MEM.container?.workingSetMiB ?? 0); if (holdIds.length && RES.LIMIT_MIB - effMiB < 150) prot.push(`container memory critical: ${Math.round(RES.LIMIT_MIB - effMiB)} MiB left`);
    MEM.protective = prot;
    const holding = holdIds.length;
    const startedAt = t - process.uptime() * 1000, q = arr => { const v = arr.filter(x => x != null).sort((a, b) => a - b); return v.length ? {p50: v[Math.floor(v.length / 2)], max: v[v.length - 1]} : null; };
    fs.writeFileSync(`${branchDir('audit-data')}/memory.json`, JSON.stringify({at: t, v: RES.RES_VERSION, providerFields: fieldInventory(), units: 'MiB (1 MiB = 1,048,576 bytes); rss = whole server process incl. bot threads',
      rssMb: rss, container: MEM.container || null, containerNote: MEM.container ? 'cgroup v' + MEM.container.v + '; workingSet = usage minus inactive file cache; levels use the higher of RSS and workingSet' : 'cgroup files not readable: levels use RSS only', limitMb: RES.LIMIT_MIB, headroomMb: +(RES.LIMIT_MIB - Math.max(rss, MEM.container?.workingSetMiB ?? 0)).toFixed(1), pct: +(Math.max(rss, MEM.container?.workingSetMiB ?? 0) / RES.LIMIT_MIB * 100).toFixed(1), protective: MEM.protective, kvStore: {usedMiB: KVS.used != null ? +(KVS.used / 1048576).toFixed(2) : null, rssMiB: KVS.rss != null ? +(KVS.rss / 1048576).toFixed(2) : null, staleCachesCleared: KVS.slimmed || 0, maxMiB: +(KVS.max / 1048576).toFixed(2), pct: KVS.pct, decisionLogsCopied: !KVS.skipDecisions, diskMiBByFolder: KVS.dirs, files: KVS.files, decisionLog: KVS.decisions || null, note: KVS.note}, 
      state: RES.stateName({level: MEM.level, rssMiB: rss, recovering: t - startedAt < 10 * 60e3, protectiveDegraded: prot.length > 0}), level: MEM.level, levelSince: MEM.since, growthMbPerMin: +(MEM.slope || 0).toFixed(1), projected60sMb: +(MEM.projected || rss).toFixed(1),
      peakMb: +MEM.peak.toFixed(1), peak24hMb: Math.max(MEM.peak, ...RST.peaks.map(p => p.mib)), restarts24h: RST.starts.filter(x => t - x < 864e5).length, afterRestart: (RST.marks || []).slice(-14), restarts7d: RST.starts.length, startedAt,
      limits: RES.L, levelEvents: MEM.events, idlePaused: MEM.paused || 0, idleRunning: runningIdle(), idleCap: MEM.idleCap ?? null, onePerCoin: OWN,
      cpu: {coresUsed: +(cpuSec / dt).toFixed(3), note: 'whole process, all threads; 1.0 = one full core'},
      parent: {heapUsedMb: mb(pm.heapUsed), heapTotalMb: mb(pm.heapTotal), externalMb: mb(pm.external), arrayBuffersMb: mb(pm.arrayBuffers), ...PM.read()},
      threads: {loopP99Ms: q(per.map(x => x.loopP99Ms)), loopMaxMs: q(per.map(x => x.loopMaxMs)), gcMsPerMin: q(per.map(x => x.gcMs)), gcMaxMs: q(per.map(x => x.gcMaxMs)), busy: q(per.map(x => x.busy))},
      jupQueue: JQ.q.length, holding, bots: bots.size, running: [...bots.values()].filter(b => b.proc).length,
      threadsHeapTotalMb: +per.reduce((a, x) => a + x.totalMb, 0).toFixed(1), threadsHeapUsedMb: +per.reduce((a, x) => a + x.usedMb, 0).toFixed(1), startQueue: startQ.length, cachedStateFiles: SF.size, candleCoins: Object.keys(CF).length, perThread: per}));
  } catch (e) { say('[memory] measurement failed: ' + String(e.message).slice(0, 120)); }
}, 60e3);
function reconcile() {
  const list = coinList(), ids = new Set(list.map(c => c.id));
  for (const id of [...bots.keys()]) if (!ids.has(id)) { say(`[${id}] removed from the coin list, stopping`); stopBot(id); }
  for (const c of list) {
    const b = bots.get(c.id), text = fs.readFileSync(c.cfg, 'utf8');
    if (restarting.has(c.id)) continue;
    if (!b) {
      // Dec 3 (screener widened to 150 coins): the 2 GB server already uses ~1.5 GB with 32 bots. A NEW screener/bounce
      // bot with no open trade waits while memory is over 1.75 GB; the owner's bots and any bot holding a trade always start.
      let holding = false; try { holding = !!JSON.parse(fs.readFileSync(`${branchDir(c.branch)}/${c.file}`, 'utf8')).pos; } catch (e) {}
      if (/^(auto|bounce)-/.test(c.id) && !holding && MEM.level >= 1 && !(MEM.level === 1 && runningIdle() + startQ.filter(x => isIdleKind(x.id)).length < (MEM.idleCap ?? 0))) { if (now() - (memSaidAt || 0) > 15 * 60e3) { memSaidAt = now(); say(`[memory] level ${MEM.level} (${rssMiB().toFixed(0)} MiB): idle bot ${c.id} waits until memory resumes`); } continue; }
      queueStart(c, holding ? 0 : /^(auto|bounce)-/.test(c.id) ? 2 : 1);
    }
    else if (b.cfgText !== text) { say(`[${c.id}] rules changed, restarting`); stopBot(c.id); restarting.add(c.id); setTimeout(() => { restarting.delete(c.id); startBot(c); }, 3000); }
    else if (!b.proc) { let h = false; try { h = !!JSON.parse(fs.readFileSync(`${branchDir(c.branch)}/${c.file}`, 'utf8')).pos; } catch (e) {} queueStart(c, h ? 0 : /^(auto|bounce)-/.test(c.id) ? 2 : 1); } // a stopped thread restarts through the memory-aware queue (holding = first)
  }
}

// ---- save results to GitHub (dashboard reads them there) ----
function pushAll() {
  if (!PUSH) return;
  for (const branch of new Set([...bots.values()].map(b => b.c.branch).concat('auto-data'))) {
    const d = branchDir(branch);
    try {
      git(['add', '-A'], d);
      try { git(['commit', '-q', '-m', 'Render bots update'], d); } catch (e) { continue; } // nothing new
      git(['push', '-q', '-f', 'origin', `HEAD:${branch}`], d);
    } catch (e) { say(`push ${branch} failed: ${String(e.stderr || e.message).slice(0, 200)}`); }
  }
}
function pullMain() {
  try { git(['fetch', '-q', '--depth', '1', 'origin', 'main']); git(['reset', '-q', '--hard', 'origin/main']); } catch (e) { say('pull main failed: ' + String(e.stderr || e.message).slice(0, 200)); }
}
// "Where the money went" panel: refresh the wallet audit here every 2 min (was a GitHub job every 30 min)
let auditBusy = false, auditOk = 0;
function runAudit() {
  if (auditBusy || exitBusy()) return; auditBusy = true;
  const p = spawn('node', [`${ROOT}/bot/audit.mjs`], {cwd: ROOT, env: {...process.env, AUDIT_OUT: `${branchDir('audit-data')}/audit.json`, LEDGER_OUT: `${branchDir('ledger-data')}/ledger.json`, STATE_ROOT: `${ROOT}/.data`}, stdio: ['ignore', 'ignore', 'pipe']});
  p.stderr.on('data', d => say('[audit] ' + String(d).trim().slice(0, 200)));
  const t = setTimeout(() => p.kill(), 5 * 60e3);
  p.on('exit', code => { clearTimeout(t); auditBusy = false; if (code) say('[audit] wallet history refresh failed (' + code + ')'); else if (!auditOk++) say('[audit] wallet history refreshed (Where the money went)'); });
}
function runAuto() {
  const p = spawn('node', [`${ROOT}/bot/auto.mjs`, branchDir('auto-data')], {cwd: ROOT, env: {...process.env, MAX_CHECKS: '3'}, stdio: ['ignore', 'pipe', 'pipe']});
  p.stdout.on('data', d => String(d).trim().split('\n').forEach(l => say('[auto] ' + l)));
  const t = setTimeout(() => p.kill(), 4 * 60e3);
  p.on('exit', () => { clearTimeout(t); reconcile(); });
}

// ---- whole-wallet snapshot (Dec 3 review fix): the dashboard total and "Where the money went" both use this one
// reading of everything in the wallet (Jupiter's on-chain balances x prices), so coins no bot is managing still count. ----
async function walletSnap() {
  if (!started || exitBusy()) return;
  try {
    // Jupiter's balance read first; if it's busy ("too many requests"), read the same balances straight from Solana.
    let b = null, why = '';
    try { const r = await jupFetch(`/ultra/v1/balances/${BOT_WALLET}`, 8, 'wallet snapshot'); if (r.ok) b = await r.json(); else why = 'Jupiter HTTP ' + r.status; } catch (e) { why = 'Jupiter ' + e.message; }
    if (!b || typeof b !== 'object' || !b.SOL) b = await solanaBalances().catch(e => { const f = botReading(); if (f) { lossStop(f.total, 'bots\' own readings'); fs.writeFileSync(`${branchDir('audit-data')}/wallet.json`, JSON.stringify(f)); throw new Error(why + '; Solana ' + e.message + ' (used the bots\' own readings: $' + f.total.toFixed(2) + ')'); } throw new Error(why + '; Solana ' + e.message); });
    const held = Object.entries(b).filter(([m, v]) => m !== 'SOL' && Number(v?.uiAmount) > 0);
    const ids = [SOL, ...held.map(([m]) => m)], px = {};
    for (let i = 0; i < ids.length; i += 50) { try { const q = await jupFetch(`/price/v3?ids=${ids.slice(i, i + 50).join(',')}`, 8, 'wallet prices'); if (q.ok) Object.assign(px, await q.json()); } catch (e) {} }
    for (const id of ids) if (!px[id] && prices[id] && now() - (priceAtMs[id] || 0) < 5 * 60e3) px[id] = prices[id]; // fall back to the bots' shared price feed
    const solPx = Number(px[SOL]?.usdPrice); if (!solPx) throw new Error('no SOL price');
    const managed = new Set(), names = {};
    for (const [k, v] of Object.entries(stateFiles())) { const c = v?.cfg; if (c?.contract) { names[c.contract] = c.coinName; if (v.pos && v.mode === 'live') managed.add(c.contract); } }
    const coins = held.map(([m, v]) => ({mint: m, name: names[m] || m.slice(0, 6), qty: Number(v.uiAmount), usd: Number(v.uiAmount) * (Number(px[m]?.usdPrice) || 0), managed: managed.has(m)}))
      .sort((x, y) => y.usd - x.usd);
    const sol = Number(b.SOL.uiAmount), coinsUsd = coins.reduce((a, c) => a + c.usd, 0);
    const out = {at: now(), sol, solPrice: solPx, solUsd: sol * solPx, coinsUsd, total: sol * solPx + coinsUsd, coins,
      unmanaged: coins.filter(c => !c.managed && c.usd >= 0.5)};
    fs.writeFileSync(`${branchDir('audit-data')}/wallet.json`, JSON.stringify(out));
    lossStop(out.total);
  } catch (e) { if (now() - (walletSnapSaid || 0) > 5 * 60e3) { walletSnapSaid = now(); say('Whole-wallet reading failed (will retry): ' + e.message.slice(0, 100)); } }
}
let walletSnapSaid = 0;
// ---- shared wallet feed (Dec 3): ~30 bots each reading the wallet made 54% of public Solana calls fail with "too
// many requests". Now the server reads it ONCE every 30 s (SOL + every coin account) and the bots use that copy for
// routine checks. Fresh reads still happen right before each buy and sell. Uses Helius while within the free budget. ----
let walletFeed = null, feedFailSaid = 0;
async function readWalletFeed() {
  if (!started) return;
  const {Connection, PublicKey} = await import('@solana/web3.js');
  const H = JSON.parse((() => { try { return fs.readFileSync(`${branchDir('audit-data')}/helius.json`, 'utf8'); } catch (e) { return '{}'; } })());
  const useH = process.env.HELIUS_URL && (H.total || 0) < 800000 && now() > heliusOffUntil;
  const urls = [useH ? process.env.HELIUS_URL : null, process.env.RPC_URL, 'https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'].filter(Boolean);
  for (const url of [...new Set(urls)]) {
    const isH = url === process.env.HELIUS_URL;
    try {
      const c = new Connection(url, {commitment: 'confirmed', disableRetryOnRateLimit: true}), owner = new PublicKey(BOT_WALLET), tokens = {};
      const lamports = await c.getBalance(owner); if (isH) serverHelius++;
      for (const prog of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
        const r = await c.getParsedTokenAccountsByOwner(owner, {programId: new PublicKey(prog)}); if (isH) serverHelius++;
        for (const a of r.value) { const i = a.account.data.parsed.info, t = tokens[i.mint] ||= {raw: '0', ui: 0, dec: i.tokenAmount.decimals}; t.raw = (BigInt(t.raw) + BigInt(i.tokenAmount.amount)).toString(); t.ui += Number(i.tokenAmount.uiAmount || 0); }
      }
      walletFeed = {at: now(), via: isH ? 'Helius' : 'public', lamports, tokens};
      return;
    } catch (e) { if (isH && /429/.test(e.message)) heliusOffUntil = now() + 60e3; if (now() - feedFailSaid > 10 * 60e3) { feedFailSaid = now(); say('Shared wallet reading failed on ' + (isH ? 'Helius' : 'a public server') + ': ' + e.message.slice(0, 80)); } }
  }
}
let serverHelius = 0, heliusOffUntil = 0;
// Helius free-plan usage (Dec 3): add up every bot's count for this month; bots stop using Helius at 800,000.
setInterval(() => {
  if (!started || !process.env.HELIUS_URL) return;
  const month = new Date().toISOString().slice(0, 7); let total = 0;
  for (const v of Object.values(stateFiles())) if (v?.helius?.month === month) total += v.helius.n || 0;
  { const sf = `${branchDir('audit-data')}/helius-server.json`; let sv = {}; try { sv = JSON.parse(fs.readFileSync(sf, 'utf8')); } catch (e) {} if (sv.month !== month) sv = {month, n: 0}; sv.n += serverHelius; serverHelius = 0; fs.writeFileSync(sf, JSON.stringify(sv)); total += sv.n; }
  let prev = {}; const f = `${branchDir('audit-data')}/helius.json`; try { prev = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
  // a bot's count can drop when its thread restarts before saving; never let the month total go backwards
  if (prev.month === month) total = Math.max(total, prev.total || 0);
  // today's calls by provider and method, errors, rate limits and average response time (all bots together)
  const day = new Date().toISOString().slice(0, 10), agg = {};
  for (const v of Object.values(stateFiles())) { const R = v?.rpcStats; if (!R || R.day !== day) continue;
    for (const [prov, P] of Object.entries(R)) { if (prov === 'day') continue; const A = agg[prov] ||= {calls: 0, errors: 0, limited: 0, ms: 0, methods: {}};
      A.calls += P.calls; A.errors += P.errors; A.limited += P.limited; A.ms += P.ms; for (const [m, n] of Object.entries(P.methods || {})) A.methods[m] = (A.methods[m] || 0) + n; } }
  for (const A of Object.values(agg)) A.avgMs = A.calls ? Math.round(A.ms / A.calls) : null;
  const dom = new Date().getUTCDate(), dim = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 0)).getUTCDate();
  const fails = {}; for (const v of Object.values(stateFiles())) for (const [k, n] of Object.entries(v?.failStages || {})) fails[k] = (fails[k] || 0) + n;
  fs.writeFileSync(f, JSON.stringify({at: now(), month, total, cap: 800000, freeLimit: 1000000, estimated: true, note: 'Counted by the bots (estimate). Helius does not report free-plan credits to the app; the Helius dashboard shows the provider-confirmed number.',
    projectedMonth: Math.round(total + (agg.helius?.calls || 0) / Math.max(1, (now() - Date.parse(day + 'T00:00:00Z')) / 3.6e6) * 24 * (dim - dom)), today: agg, sellFailStages: fails}));
}, 60e3);
// Review (Dec 3): when both balance services refuse, the 60% loss stop still needs a total. Use the bots' own newest
// SOL reading (each bot reads it before buying) plus what every open trade is worth now. Marked as such.
function botReading() {
  let sol = null, solAt = 0, coins = 0;
  for (const v of Object.values(stateFiles())) {
    if (!v || v.mode !== 'live') continue;
    if (Number.isFinite(v.walletUsd) && (v.walletAt || 0) > solAt) { sol = v.walletUsd; solAt = v.walletAt; }
    if (v.pos && v.pos.qty && v.price) coins += v.pos.qty * v.price;
  }
  if (sol == null || now() - solAt > 15 * 60e3) return null;
  return {at: now(), source: 'bot readings', solUsd: sol, solAt, coinsUsd: coins, total: sol + coins, coins: [], unmanaged: []};
}
// Alert when the loss stop has had no fresh wallet total for 10+ minutes (it can't see losses then).
setInterval(() => {
  if (!started) return;
  let w = null; try { w = JSON.parse(fs.readFileSync(`${branchDir('audit-data')}/wallet.json`, 'utf8')); } catch (e) {}
  const age = w ? now() - w.at : Infinity, f = `${branchDir('audit-data')}/wallet-alert.json`;
  if (age > 10 * 60e3) { fs.writeFileSync(f, JSON.stringify({at: now(), stale: true, lastAt: w?.at || null, text: 'The 60% loss stop has no fresh wallet total (last ' + (w ? Math.round(age / 60e3) + ' min ago' : 'never') + '). It will act again as soon as a reading comes in.'})); if (now() - (staleSaid || 0) > 15 * 60e3) { staleSaid = now(); say('ALERT: wallet total is ' + (w ? Math.round(age / 60e3) + ' min' : 'never') + ' old; the 60% loss stop cannot see losses until it updates.'); } }
  else fs.writeFileSync(f, JSON.stringify({at: now(), stale: false}));
}, 60e3);
let staleSaid = 0;
// Review C (Dec 3): keep the market-breadth readings the bots decide on, so any day can be looked back at later.
async function marketHistory() {
  if (!started) return;
  try {
    const r = await fetch('https://raw.githubusercontent.com/claytonscoot/Memebot/screener-data/screener.json?t=' + now(), {signal: AbortSignal.timeout(15000)});
    const j = await r.json(); if (j?.coins) SCR = j; const cs = (j.coins || []).filter(c => Number.isFinite(c.ch1h) && (process.env.MKT_V2 !== 'off' && (j.coins || []).some(x => x.breadth2) ? c.breadth2 === true : c.breadth !== false)), v = cs.map(c => c.ch1h).sort((a, b) => a - b);
    const f = `${branchDir('audit-data')}/market-history.json`; let h = []; try { h = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    h.push({at: now(), readingAt: j.updated || null, n: cs.length, up1h: cs.length ? +(cs.filter(c => c.ch1h > 0).length / cs.length).toFixed(3) : null, med1h: v.length ? +v[v.length >> 1].toFixed(2) : null, sol: Number(prices[SOL]?.usdPrice) || null});
    fs.writeFileSync(f, JSON.stringify(h.filter(x => x.at >= now() - 30 * 864e5)));
  } catch (e) {}
}
// ---- buy pause (owner, Dec 3): one switch for every bot. On = no new buys and no adds; stops and sells keep running and
// nothing is sold because of it. Turned on by the owner's Pause button on the dashboard, or automatically when the whole
// wallet falls 60% within a day. Only the owner turns it back off (through Claude: a commit of bot/resume.json). ----
const ctlFile = () => `${branchDir('audit-data')}/control.json`;
function readCtl() { try { return JSON.parse(fs.readFileSync(ctlFile(), 'utf8')); } catch (e) { return {paused: false}; } }
function setPause(why, by) {
  const c = readCtl(); if (c.paused) return c;
  const n = {paused: true, why, by, at: now()};
  fs.writeFileSync(ctlFile(), JSON.stringify(n)); say('BUYING PAUSED: ' + why); return n;
}
function lossStop(total, src) {
  if (!(total > 0)) return;
  const f = `${branchDir('audit-data')}/equity.json`;
  let h = []; try { h = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
  h.push([now(), +total.toFixed(2)]); h = h.filter(([t]) => t >= now() - 7 * 864e5); // keep a week of readings (survives restarts via memory)
  fs.writeFileSync(f, JSON.stringify(h));
  // eq-long (owner Dec 8, wallet graph): one reading per 30 min, kept a year, so the dashboard graph loads a small
  // file (~1.5 KB a day) instead of the 2-minute readings. First run backfills from the week above. Display only.
  try { const fl = `${branchDir('audit-data')}/equity-long.json`; let L = []; try { L = JSON.parse(fs.readFileSync(fl, 'utf8')); } catch (e) {}
    let ch = false; if (!L.length) for (const p of h) if (!L.length || p[0] - L[L.length - 1][0] >= 30 * 60e3) { L.push(p); ch = true; }
    if (now() - L[L.length - 1][0] >= 30 * 60e3) { L.push([now(), +total.toFixed(2)]); ch = true; }
    if (ch) { fs.writeFileSync(fl, JSON.stringify(L.filter(([t]) => t >= now() - 365 * 864e5))); } } catch (e) {}
  const ctl = readCtl(), from = Math.max(now() - 24 * 3.6e6, ctl.resumedAt || 0), day = h.filter(([t]) => t >= from);
  const hi = Math.max(...day.map(x => x[1])), last2 = day.slice(-2);
  // two readings in a row at or under 40% of the day's high (one odd reading can't trigger it)
  const tripped = hi >= 5 && last2.length === 2 && last2.every(x => x[1] <= hi * 0.4); // brk-min5 (Dec 11): an emptied wallet (owner withdrawal, $0 readings) can't trip it
  // Status for the dashboard (review, Dec 3). A buy breaker only stops NEW buys; it does not protect open trades.
  try { fs.writeFileSync(`${branchDir('audit-data')}/breaker.json`, JSON.stringify({at: now(), current: total, reference: hi, referenceFrom: from, declinePct: hi > 0 ? (1 - total / hi) * 100 : 0, thresholdPct: 60,
    source: src || 'whole-wallet reading', status: ctl.paused ? 'buys paused' : tripped ? 'tripping' : 'armed', reason: ctl.paused ? ctl.why : null, readingsToday: day.length})); } catch (e) {}
  if (tripped) setPause(`the wallet fell 60%+ in a day ($${hi.toFixed(2)} high, $${total.toFixed(2)} now). Automatic stop`, 'loss stop');
}
function checkResume() {
  const c = readCtl(); if (!c.paused) return;
  let r; try { r = JSON.parse(fs.readFileSync(`${ROOT}/bot/resume.json`, 'utf8')); } catch (e) { return; }
  const at = Date.parse(r.resumeAt);
  if (at > c.at && at <= now() + 5 * 60e3) {
    fs.writeFileSync(ctlFile(), JSON.stringify({paused: false, resumedAt: now(), note: r.note || 'resumed by the owner', lastPause: c}));
    // the 60% day count starts fresh from the resume, but the wallet history itself is kept (review, Dec 3)
    say('Buying RESUMED by the owner: ' + (r.note || ''));
  }
}
async function solanaBalances() {
  const call = async (url, method, params) => { const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}), signal: AbortSignal.timeout(15000)}); if (!r.ok) throw new Error('HTTP ' + r.status); const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 80)); return j.result; };
  const urls = [...new Set([process.env.RPC_URL, 'https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'].filter(Boolean))];
  let last;
  for (const url of urls) {
    try {
      const out = {SOL: {uiAmount: (await call(url, 'getBalance', [BOT_WALLET])).value / 1e9}};
      for (const prog of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
        const r = await call(url, 'getTokenAccountsByOwner', [BOT_WALLET, {programId: prog}, {encoding: 'jsonParsed'}]);
        for (const a of r.value) { const i = a.account.data.parsed.info; const ui = Number(i.tokenAmount.uiAmount || 0); out[i.mint] = {uiAmount: (out[i.mint]?.uiAmount || 0) + ui}; }
      }
      return out;
    } catch (e) { last = e; }
  }
  throw last;
}
// Every real-money trade from every bot, including bots that were removed or retired (Dec 3 review fix: the dashboard
// only counted bots still running, so 5 trades / -$5.04 were missing).
function tradeHistory() {
  if (!started) return;
  const trades = [];
  for (const [k, v] of Object.entries(stateFiles())) {
    if (!v || !Array.isArray(v.closed)) continue;
    const coin = v.cfg?.coinName || k.split('/')[1].replace('.json', '');
    if (v.mode === 'live') for (const t of v.closed) trades.push({...t, coin, file: k});
    if (v.liveHistory?.closed) for (const t of v.liveHistory.closed) trades.push({...t, coin, file: k});
  }
  // MB-54: costs rebuilt from on-chain transactions for trades whose cost was lost in a crash (bot/cost-corrections.json)
  let fix = {}; try { fix = JSON.parse(fs.readFileSync(new URL('./cost-corrections.json', import.meta.url), 'utf8')); } catch (e) {}
  for (const t of trades) { const c = t.sig && fix[t.sig]; if (c) Object.assign(t, {cost: c.cost, pnl: c.pnl, costUnknown: false, costSource: c.costSource, corrected: true}); }
  trades.sort((a, b) => b.at - a.at);
  const pnl = trades.reduce((a, t) => a + (t.pnl || 0), 0);
  // Review G/H (Dec 3): whole positions (first buy + adds + every partial sell = one trade), newest first
  const positions = [];
  for (const [k, v] of Object.entries(stateFiles())) if (v?.mode === 'live' && Array.isArray(v.positions)) for (const p of v.positions) positions.push({...p, file: k});
  positions.sort((a, b) => b.closedAt - a.closedAt);
  try { fs.writeFileSync(`${branchDir('audit-data')}/history.json`, JSON.stringify({at: now(), n: trades.length, wins: trades.filter(t => t.pnl > 0).length, pnl, trades: trades.slice(0, 300), positions: positions.slice(0, 200)})); } catch (e) {}
}

// ---- HTTP: price feed for the bots + health page ----
http.createServer((req, res) => { try { handle(req, res); } catch (e) { say('web error: ' + e.message); try { res.end(); } catch (e2) {} } }).listen(PORT, () => say('Listening on ' + PORT));
function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/pause') { // the dashboard's Pause button (it can only pause, never resume)
    const hdr = {'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store'};
    if (req.method !== 'POST' || !LIVE || !started) { res.writeHead(req.method === 'POST' ? 503 : 405, hdr); return res.end('{}'); }
    const c = setPause('you pressed Pause on the dashboard', 'owner');
    res.writeHead(200, hdr); return res.end(JSON.stringify(c));
  }
  if (u.pathname === '/resume') { // Dec 6 (owner): the dashboard can turn buying back on after the owner's own Pause tap.
    // A pause from the 60% one-day loss stop is NOT lifted here (that still needs the owner through Claude).
    const hdr = {'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store'};
    if (req.method !== 'POST' || !LIVE || !started) { res.writeHead(req.method === 'POST' ? 503 : 405, hdr); return res.end('{}'); }
    const c = readCtl();
    if (c.paused && c.by !== 'owner') { res.writeHead(409, hdr); return res.end(JSON.stringify({...c, refused: 'the 60% loss stop paused buying; ask Claude to resume'})); }
    if (c.paused) { const n = {paused: false, resumedAt: now(), note: 'resumed from the dashboard by the owner', lastPause: c}; fs.writeFileSync(ctlFile(), JSON.stringify(n)); say('Buying RESUMED from the dashboard'); res.writeHead(200, hdr); return res.end(JSON.stringify(n)); }
    res.writeHead(200, hdr); return res.end(JSON.stringify(c));
  }
  if (u.pathname === '/own') { const id = u.searchParams.get('id'), gen = u.searchParams.get('gen'), mint = u.searchParams.get('mint'), why = fenceCheck(id, gen, mint); if (!why) claim(CLAIMS, mint, id, gen, now()); res.writeHead(200, {'content-type': 'application/json'}); return res.end(JSON.stringify({ok: !why, why})); }
  if (u.pathname === '/jupq') { // bot threads' Jupiter calls (MB-48 queue)
    const path = u.searchParams.get('path') || '', prio = Math.max(1, Math.min(9, +u.searchParams.get('p') || 8));
    if (!/^\/(swap\/v1\/(quote|swap)|ultra\/v1\/balances\/|tokens\/v2\/|price\/v3)/.test(path)) { res.writeHead(400); return res.end('{}'); }
    // Dec 3 4 PM CT: a bot gives up on its request after 15 s and asks again on its next step, but the queue kept the
    // old copy for up to 60 s and still sent it: dead requests piled up (90 waiting) and kept Jupiter refusing us.
    // Now a bot's request expires after 13 s, before the bot stops waiting for it.
    const go = body => jupQueued(path, {method: req.method, body: body || null, prio, maxWaitMs: 13000, label: (u.searchParams.get('l') || '') + 'bot ' + path.split('?')[0].slice(0, 22)})
      .then(r => { res.writeHead(r.status, {'content-type': 'application/json', 'x-queue-wait-ms': String(r.waitedMs), 'x-upstream-ms': String(r.upMs ?? ''), 'x-tries': String(r.tries ?? ''), 'x-backoff-ms': String(r.backoffMs ?? '')}); res.end(r.text); })
      .catch(e => { res.writeHead(e.status || 502, {'content-type': 'application/json'}); res.end(JSON.stringify({error: e.message})); });
    if (req.method === 'POST') { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => go(b)); return; }
    return go(null);
  }
  if (u.pathname === '/candles') { // shared candle feed for the bot threads
    const mint = u.searchParams.get('mint'); cfWant(mint, u.searchParams.get('pool') || null, Math.max(1, Math.min(9, +u.searchParams.get('p') || 5)), u.searchParams.get('m5') === '1');
    res.writeHead(200, {'content-type': 'application/json'}); return res.end(JSON.stringify(cfAnswer(mint)));
  }
  if (u.pathname === '/wallet-feed') { res.writeHead(200, {'content-type': 'application/json'}); return res.end(JSON.stringify(walletFeed || {})); }
  // MB-54 (Dec 3): every fill is saved to the memory store the moment it happens (not with the 5-s state save), so a
  // trade adopted after a crash gets its REAL cost from its buy, not its value when found (QI: $7.18 vs $7.23).
  if (u.pathname === '/fill') {
    if (req.method === 'POST') { let b = ''; req.on('data', d => { b += d; }); req.on('end', async () => {
      try { const f = JSON.parse(b); if (!f.mint) throw new Error('no mint'); const l = (fills[f.mint] ||= []); l.push({...f, savedAt: now()}); fills[f.mint] = l.slice(-10);
        if (kv) await kv.set('fill:' + f.mint, JSON.stringify(fills[f.mint])); res.writeHead(200); res.end('{}'); } catch (e) { res.writeHead(400); res.end('{}'); } }); return; }
    const m = u.searchParams.get('mint') || '';
    (async () => { let l = fills[m]; if (!l && kv) { try { l = JSON.parse(await kv.get('fill:' + m) || '[]'); fills[m] = l; } catch (e) {} }
      res.writeHead(200, {'content-type': 'application/json'}); res.end(JSON.stringify(l || [])); })();
    return;
  }
  if (u.pathname === '/info') {
    const id = u.searchParams.get('ids'); mints.add(id);
    if (u.searchParams.get('hot') === '1') hot[id] = now() + 20e3;
    res.writeHead(200, {'content-type': 'application/json'});
    return res.end(JSON.stringify(infos[id] && now() - infoAtMs[id] < 45e3 ? [dsTx[id] && now() - dsTx[id].at < 60e3 ? {...infos[id], _ds: dsTx[id]} : infos[id]] : []));
  }
  if (u.pathname === '/prices') {
    const id = u.searchParams.get('ids'); mints.add(id);
    if (u.searchParams.get('hot') === '1') hot[id] = now() + 20e3;
    res.writeHead(200, {'content-type': 'application/json'});
    const a = bestPrice(id), b = bestPrice(SOL); // Jupiter, or DexScreener when Jupiter's price is old (Dec 3)
    return res.end(JSON.stringify(a && b ? {[id]: a, [SOL]: b} : {})); // review C: each price carries when it was read
  }
  // Live results for the dashboard (only once this server is the one trading for real)
  const m = u.pathname.match(/^\/state\/([a-z0-9-]+)\/([A-Za-z0-9_-]+\.json)$/);
  if (m && PRIVATE.has(m[1])) { res.writeHead(404, {'access-control-allow-origin': '*'}); return res.end('{}'); } // review default: ledger and decision logs stay private
  if (m || u.pathname === '/state-all') {
    const hdr = {'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store'};
    // bw-gzip (owner Dec 8 6:10 AM CT, Render bandwidth email: 70% of the free 5 GB used): the dashboard polls these files every
    // 75 s; JSON compresses about 6-10x, so send it gzipped to any browser that accepts it. Same data, much less bandwidth.
    const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || '')), sendBody = (code, body) => { const b = Buffer.isBuffer(body) ? body : Buffer.from(String(body)); if (gz && b.length > 512) { res.writeHead(code, {...hdr, 'content-encoding': 'gzip', vary: 'Accept-Encoding'}); return res.end(zlib.gzipSync(b)); } res.writeHead(code, hdr); return res.end(b); };
    if (!LIVE) { res.writeHead(404, hdr); return res.end('{}'); }
    if (!started) { // a new copy is waiting to take over: serve the trading copy's latest saved results from memory
      if (!kv) { res.writeHead(404, hdr); return res.end('{}'); }
      if (!m) { res.writeHead(503, hdr); return res.end(JSON.stringify({switching: true})); }
      kv.get('f:' + m[1] + '/' + m[2]).then(async t => { if (!t) { const z = await kv.get('z:' + m[1] + '/' + m[2]); if (z) t = zUnpack(z); } if (t) { sendBody(200, t); } else { res.writeHead(404, hdr); res.end('{}'); } }).catch(() => { try { res.writeHead(404, hdr); res.end('{}'); } catch (e) {} });
      return;
    }
    if (m) { let body; try { body = fs.readFileSync(`${ROOT}/.data/${m[1]}/${m[2]}`); } catch (e) { res.writeHead(404, hdr); return res.end('{}'); } return sendBody(200, body); }
    return sendBody(200, JSON.stringify(Object.fromEntries(Object.entries(stateFiles()).filter(([k]) => !PRIVATE.has(k.split('/')[0])))));
  }
  res.writeHead(200, {'content-type': 'application/json', 'access-control-allow-origin': '*'});
  res.end(JSON.stringify({ok: true, started, walletOk, live: /^on$/i.test(process.env.LIVE_TRADING || ''), push: PUSH, priceAgeSec: Math.round((now() - priceAt) / 1000),
    bots: [...bots.values()].map(b => ({id: b.c.id, running: !!b.proc}))}, null, 1)); // review default: the server log is no longer public (it stays in Render's logs)
}

// ---- memory that survives restarts (Render Key Value) + one-copy-at-a-time lock ----
// Every bot's results file is copied to Key Value every few seconds while trading for real. On a restart or redeploy
// the new copy waits until the old one has stopped and saved, then picks up exactly where it left off.
let kv = null, started = false, handedOver = false;
const cache = {};
// MB-50 (Dec 3 9:35 PM CT): every caller used to read and parse ALL ~90 state files (about 12 MB of JSON) each time, and
// saveKV did that every 5 s and kept a full text copy of every file. Now a file is only read again when it changed
// (same modification time and size = the parsed copy is reused), and the memory store is updated by modification time.
const SF = new Map(); // 'branch/file' -> {m, s, v}
function stateList() {
  const out = [], base = `${ROOT}/.data`;
  if (!fs.existsSync(base)) return out;
  // Dec 3 3:49 PM CT: cash-reservations.json sits at the top of .data (not in a folder); reading it as a folder
  // crashed the server in a loop right after the QI buy. Only folders are scanned now.
  for (const b of fs.readdirSync(base)) { let isDir = false; try { isDir = fs.statSync(`${base}/${b}`).isDirectory(); } catch (e) {} if (!isDir) continue;
    for (const f of fs.readdirSync(`${base}/${b}`).filter(f => f.endsWith('.json'))) out.push([`${b}/${f}`, `${base}/${b}/${f}`]); }
  return out;
}
function stateFiles() {
  const out = {}, seen = new Set();
  for (const [k, p] of stateList()) {
    seen.add(k);
    try { const st = fs.statSync(p), c = SF.get(k);
      // inode too: a bot's atomic save (temp file + rename) gives the file a new inode even if time and size match
      if (c && c.m === st.mtimeMs && c.s === st.size && c.i === st.ino) { out[k] = c.v; continue; }
      const v = JSON.parse(fs.readFileSync(p, 'utf8')); SF.set(k, {m: st.mtimeMs, s: st.size, i: st.ino, v}); out[k] = v; } catch (e) {}
  }
  for (const k of SF.keys()) if (!seen.has(k)) SF.delete(k);
  return out;
}
// KV capacity guard (Dec 4, 5:50 AM CT): the free Key Value store has a 25 MiB limit with "noeviction" (a full store
// REFUSES writes, including the trading lock and handover keys). It was at 22.1 of 25 MiB and growing ~0.75 MiB/hour.
// Every 5 min: read used memory and the size of each state folder on disk. Above 85% the big, append-only decision logs
// stop being copied to the store (they stay on local disk and nothing is deleted); trading state, locks and handover
// always keep priority.
const KVS = {at: 0, used: null, max: 26214400, pct: null, skipDecisions: false, dirs: {}, files: 0, note: null};
async function kvStats() {
  if (!kv || Date.now() - KVS.at < 5 * 60e3) return; KVS.at = Date.now();
  try { const info = await kv.sendCommand(['INFO', 'memory']); const g = k => { const m = String(info).match(new RegExp(k + ':(\\d+)')); return m ? +m[1] : null; };
    KVS.used = g('used_memory'); KVS.rss = g('used_memory_rss'); const mx = g('maxmemory'); if (mx) KVS.max = mx; KVS.pct = KVS.used && KVS.max ? +(KVS.used / KVS.max * 100).toFixed(1) : null; } catch (e) { KVS.note = 'INFO failed: ' + String(e.message).slice(0, 80); }
  const dirs = {}, dec = {files: 0, bytes: 0, largest: 0, largestFile: null, legacyFiles: 0, legacyBytes: 0, dailyFiles: 0, dailyBytes: 0}; let n = 0;
  for (const [k, p] of stateList()) { try { const z = fs.statSync(p).size, d = k.split('/')[0]; dirs[d] = (dirs[d] || 0) + z; n++;
    if (d === 'decisions') { dec.files++; dec.bytes += z; if (z > dec.largest) { dec.largest = z; dec.largestFile = k; } if (/-\d{4}-\d{2}-\d{2}\.json$/.test(k)) { dec.dailyFiles++; dec.dailyBytes += z; } else { dec.legacyFiles++; dec.legacyBytes += z; } } } catch (e) {} }
  KVS.decisions = dec; // Dec 4: measured decision-log size (legacy whole-rewrite files vs new append-only daily files)
  KVS.dirs = Object.fromEntries(Object.entries(dirs).sort((a, b) => b[1] - a[1]).map(([d, z]) => [d, +(z / 1048576).toFixed(2)])); KVS.files = n;
  // Stale price caches (Dec 4): a stopped bot's 4-hour price history is useless once it is 4 h old (a bot drops it on
  // start anyway), but it was being kept in the store for every coin ever rotated in. Clear it in files of bots that
  // are not running and have not been written for 4 h+. Learning, reviews, logs and trades in the file are untouched.
  try { const running = new Set([...bots.values()].filter(b => b.proc).map(b => `${b.c.branch}/${b.c.file}`)); let slim = 0;
    for (const [k, p] of stateList()) { if (!/^(bounce|auto)-data\//.test(k) || /-config\.json$|^bounce-data\/(pool|funnel-mem|active)\.json$/.test(k) || running.has(k)) continue;
      let st; try { st = fs.statSync(p); } catch (e) { continue; } if (Date.now() - st.mtimeMs < 4 * 3.6e6 || st.size < 20e3) continue;
      let v; try { v = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { continue; } if (!Array.isArray(v.hist) || !v.hist.length || v.pos || v.pendingTx) continue;
      v.hist = []; v.histClearedAt = Date.now(); fs.writeFileSync(p + '.tmp', JSON.stringify(v)); fs.renameSync(p + '.tmp', p); slim++; }
    KVS.slimmed = (KVS.slimmed || 0) + slim; if (slim) say(`[kv] cleared stale 4-hour price caches in ${slim} stopped coin files (learning kept)`); } catch (e) { KVS.note = 'slim failed: ' + String(e.message).slice(0, 80); }
  const was = KVS.skipDecisions; KVS.skipDecisions = KVS.pct != null ? (was ? KVS.pct > 65 : KVS.pct > 70) : was; // Render's container for the store ran ~7 MiB above used_memory (22.1 vs 15.2), so act at 70%
  if (KVS.skipDecisions !== was) say(`[kv] store at ${KVS.pct}% of ${Math.round(KVS.max / 1048576)} MiB: decision logs ${KVS.skipDecisions ? 'no longer copied to the store (kept on local disk)' : 'copied again'}`);
}
// kv-z (Dec 6 12:55 AM CT): the free store hit its 25 MiB limit and refused every save from ~Dec 5 evening, so the
// 10:44 PM restart brought back an old JOB file (its trade was re-found at that moment's price). Files are now stored
// gzip-compressed under 'z:' (about 6x smaller); an old plain 'f:' copy is deleted once its compressed copy is written.
// Restore prefers a plain 'f:' copy when one exists (only an older server version writes those, and it writes them after
// any conversion), else the compressed one.
const zPack = t => zlib.gzipSync(Buffer.from(t, 'utf8')).toString('base64'), zUnpack = b => zlib.gunzipSync(Buffer.from(b, 'base64')).toString('utf8');
// Before taking the lock: shrink the store so the old copy's handover save fits. Each plain file is read, deleted, then
// written back compressed (delete first: a full store refuses writes but always allows deletes). Nothing is dropped.
async function compactKV() {
  if (!kv || !LIVE) return;
  let n = 0, before = 0, after = 0, failed = 0;
  for (const key of await kv.keys('f:*')) {
    try { const t = await kv.get(key); if (t == null) continue; const z = zPack(t), k = key.slice(2);
      const cur = await kv.get('z:' + k); if (cur != null) { /* an older compressed copy: the plain one is newer */ await kv.del('z:' + k); }
      await kv.del(key); await kv.set('z:' + k, z); n++; before += t.length; after += z.length;
      // a plain copy the old server wrote meanwhile stays (it is newer); restore prefers it
    } catch (e) { failed++; say('memory compact: ' + key + ' ' + String(e.message).slice(0, 80)); }
  }
  if (n || failed) say(`[kv] compressed ${n} saved files (${(before / 1048576).toFixed(1)} -> ${(after / 1048576).toFixed(1)} MiB)${failed ? ', ' + failed + ' failed' : ''}`);
}
async function saveKV() {
  if (!kv || !LIVE || !started) return;
  try {
    try { await kv.set('mode', 'live'); } catch (e) {}
    await kvStats();
    for (const [k, p] of stateList()) { let st; try { st = fs.statSync(p); } catch (e) { continue; } const mark = st.mtimeMs + ':' + st.size + ':' + st.ino; // inode: atomic saves (rename) change it
      if (cache[k] === mark) continue;
      if (KVS.skipDecisions && (k.startsWith('decisions/') || k.startsWith('conf-data/'))) continue; // conflog-v1: confidence history is dropped from the store first when it is full
      const t = fs.readFileSync(p, 'utf8'); try { JSON.parse(t); } catch (e) { continue; } // never store a half-written file
      try { await kv.set('z:' + k, zPack(t)); } catch (e) { await kv.del('f:' + k); await kv.set('z:' + k, zPack(t)); } // full store: drop the plain copy first
      await kv.del('f:' + k); cache[k] = mark; }
  } catch (e) { say('memory save failed: ' + e.message); }
}
async function restoreKV() {
  if (!kv || !LIVE || (await kv.get('mode')) !== 'live') return say('No saved memory to restore (first live start): using the last results from GitHub.');
  let n = 0; const plain = new Set((await kv.keys('f:*')).map(k => k.slice(2)));
  for (const key of [...plain].map(k => 'f:' + k).concat((await kv.keys('z:*')).filter(k => !plain.has(k.slice(2))))) {
    const [b, f] = key.slice(2).split('/'); let t = await kv.get(key); if (t == null) continue;
    if (key.startsWith('z:')) { try { t = zUnpack(t); } catch (e) { say('memory restore: ' + key + ' unreadable'); continue; } }
    try { JSON.parse(t); } catch (e) { continue; }
    if (!/^[a-z0-9-]+$/.test(b) || !/^[A-Za-z0-9_-]+\.json$/.test(f)) continue;
    fs.writeFileSync(`${branchDir(b)}/${f}`, t); { const st = fs.statSync(`${branchDir(b)}/${f}`); cache[`${b}/${f}`] = st.mtimeMs + ':' + st.size + ':' + st.ino; } n++;
  }
  say(`Restored ${n} saved files from memory.`);
}
// savefix-v1 (Dec 10): from 11:56 AM to ~2 PM CT every memory save failed (a code comment swallowed a line), so the store
// held 11:56 AM files and each restart brought back old trades (JOB, baton, NIO without its adds). bot/restore-pack.json.gz
// is a copy of every live file taken from the running server just before this fix; it is applied ONCE (store flag + 90 min
// age limit), after the normal restore, so the bots continue from where they really were.
async function applyRestorePack() {
  let P; try { P = JSON.parse(zlib.gunzipSync(fs.readFileSync(`${ROOT}/bot/restore-pack.json.gz`)).toString('utf8')); } catch (e) { return; }
  if (!P?.id || !P.files || !(now() - P.at < 90 * 60e3)) return say('[restore-pack] ' + (P?.id || '?') + ' not applied (too old or empty)');
  if (kv) { try { if (await kv.get('pack:' + P.id)) return say('[restore-pack] ' + P.id + ' was already applied'); } catch (e) {} }
  let n = 0;
  for (const [k, v] of Object.entries(P.files)) { const [b, f] = k.split('/');
    if (!/^[a-z0-9-]+$/.test(b) || !/^[A-Za-z0-9_-]+\.json$/.test(f)) continue;
    try { fs.writeFileSync(`${branchDir(b)}/${f}`, JSON.stringify(v)); n++; } catch (e) {} }
  if (kv) { try { await kv.set('pack:' + P.id, String(now()), {PX: 7 * 864e5}); } catch (e) {} }
  say(`[restore-pack] ${P.id}: ${n} files written from the copy taken ${Math.round((now() - P.at) / 60e3)} min ago (${P.note || ''})`);
}
// Review A2 (Dec 3): the lock is renewed atomically (only if it is still ours), and every bot thread re-checks a lease
// file right before it sends anything. Lost lock = nothing is sent; a memory-store outage still lets sells out for 10 min.
const LEASE_FILE = `${ROOT}/lease.json`, PRIVATE = new Set(['decisions', 'ledger-data']);
const writeLease = (until, lost) => { try { fs.writeFileSync(LEASE_FILE + '.tmp', JSON.stringify({token: ME, until, lost: !!lost})); fs.renameSync(LEASE_FILE + '.tmp', LEASE_FILE); } catch (e) {} };
async function takeLock() {
  if (!kv) return;
  // Review (Dec 3): ask the old copy to hand over right away (it stops its bots, saves, and releases the lock),
  // instead of waiting minutes for Render to shut it down. It keeps answering the dashboard from saved memory.
  try { await kv.set('handover', ME, {PX: 120000}); } catch (e) {}
  for (let i = 0; ; i++) {
    if (await kv.set('lock', ME, {NX: true, PX: 30000})) { writeLease(now() + 25e3); return; }
    if (i % 10 === 0) say('Waiting for the old copy of the server to stop and save before trading...');
    await new Promise(r => setTimeout(r, 3000));
  }
}
async function keepLock() {
  if (!kv) return;
  try {
    const t0 = now();
    const ho = await kv.get('handover').catch(() => null);
    if (ho && ho !== ME && started === true) {
      say('A newly deployed copy asked to take over: stopping my bots, saving, and handing over the lock.');
      writeLease(0, true); for (const id of [...bots.keys()]) stopBot(id);
      await Promise.race([Promise.all([...stopping.values()]), new Promise(r => setTimeout(r, 10e3))]);
      await saveKV(); started = false;
      await kv.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", {keys: ['lock'], arguments: [ME]});
      handedOver = true; return;
    }
    if (handedOver) return;
    let ok = await kv.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) elseif redis.call('exists',KEYS[1])==0 then redis.call('set',KEYS[1],ARGV[1],'PX',ARGV[2]) return 2 else return 0 end", {keys: ['lock'], arguments: [ME, '30000']});
    if (!ok) { writeLease(0, true); say('Another copy took over. Stopping my bots.'); for (const id of [...bots.keys()]) stopBot(id); started = false; setTimeout(() => process.exit(0), 3000); return; }
    if (ok === 2) say('Trading lock had expired; taken back (no other copy held it).');
    writeLease(t0 + 25e3);
  } catch (e) { say('lock check failed (sells may continue for 10 min, buys wait): ' + e.message); }
}

// ---- wallet check: the key in Render must open the bot wallet (only the public address is ever logged) ----
const BOT_WALLET = '8uWma3XFEVRWMHwwsHGRYkX5AoCoqz8MRUKRyWN25mra';
let walletOk = null, unlockedKey = null;
async function checkWallet() {
  const raw = (process.env.BOT_PRIVATE_KEY || '').trim();
  if (!raw) { walletOk = null; return say('Wallet check: no BOT_PRIVATE_KEY set yet.'); }
  try {
    const {Keypair} = await import('@solana/web3.js'), bs58 = (await import('bs58')).default, crypto = await import('node:crypto');
    let kp = null;
    try { kp = raw.startsWith('[') ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))) : (bs58.decode(raw).length === 64 ? Keypair.fromSecretKey(bs58.decode(raw)) : null); } catch (e) {}
    if (!kp) kp = Keypair.fromSeed(crypto.scryptSync(raw, 'memebot-steady-wallet-v1', 32, {N: 2 ** 17, r: 8, p: 1, maxmem: 512 * 1024 * 1024}));
    const a = kp.publicKey.toBase58();
    walletOk = a === BOT_WALLET;
    if (walletOk) unlockedKey = bs58.encode(kp.secretKey);
    say(`Wallet check: key opens ${a.slice(0, 4)}…${a.slice(-4)}, ${walletOk ? 'MATCHES the bot wallet' : 'DOES NOT match the bot wallet ' + BOT_WALLET.slice(0, 4) + '…' + BOT_WALLET.slice(-4)}.`);
  } catch (e) { walletOk = false; say('Wallet check failed: ' + e.message); }
}

// ---- give back the rent on empty coin accounts (Solana holds ~0.0015 SOL per account) ----
// Only accounts with a zero balance, and never one for a coin any running bot trades (it would just be re-created).
async function closeEmptyAccounts() {
  if (!LIVE || !started || !unlockedKey) return;
  if (exitBusy()) { setTimeout(closeEmptyAccounts, 2 * 60e3); return; }
  try {
    const {Connection, Keypair, PublicKey, Transaction, TransactionInstruction} = await import('@solana/web3.js'), bs58 = (await import('bs58')).default;
    const kp = Keypair.fromSecretKey(bs58.decode(unlockedKey));
    const send = new Connection(process.env.HELIUS_URL || process.env.RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
    const idx = new Connection('https://api.mainnet-beta.solana.com', 'confirmed');
    const botMints = new Set([...bots.values()].map(b => { try { return JSON.parse(b.cfgText).contract; } catch (e) { return null; } }));
    let n = 0, sol = 0;
    for (const prog of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
      const r = await idx.getParsedTokenAccountsByOwner(kp.publicKey, {programId: new PublicKey(prog)});
      for (const a of r.value) {
        const i = a.account.data.parsed.info;
        if (i.tokenAmount.amount !== '0' || botMints.has(i.mint)) continue;
        try {
          const ix = new TransactionInstruction({programId: new PublicKey(prog), data: Buffer.from([9]), keys: [
            {pubkey: a.pubkey, isSigner: false, isWritable: true}, {pubkey: kp.publicKey, isSigner: false, isWritable: true}, {pubkey: kp.publicKey, isSigner: true, isWritable: false}]});
          const {blockhash} = await send.getLatestBlockhash();
          const tx = new Transaction({feePayer: kp.publicKey, recentBlockhash: blockhash}).add(ix);
          // Review (Dec 3): same pre-sign rules as trades. One instruction only: close-account on a token program, for an
          // account holding zero coins, refund going to the bot wallet itself, and only while this copy holds the lock.
          const me = kp.publicKey.toBase58(), only = tx.instructions.length === 1 ? tx.instructions[0] : null;
          const okIx = only && only.programId.toBase58() === prog && only.data.length === 1 && only.data[0] === 9 && only.keys[1].pubkey.toBase58() === me && only.keys[2].pubkey.toBase58() === me;
          if (!okIx || i.tokenAmount.amount !== '0' || tx.feePayer.toBase58() !== me) { say('Empty-account close refused by the pre-sign check'); continue; }
          if (!kv || (await kv.get('lock')) !== ME) { say('Empty-account close skipped: this copy does not hold the trading lock'); return; }
          tx.sign(kp);
          const sig = await send.sendRawTransaction(tx.serialize());
          for (let k = 0; k < 15; k++) { await new Promise(r => setTimeout(r, 2000)); const st = (await send.getSignatureStatuses([sig], {searchTransactionHistory: true})).value[0]; if (st?.confirmationStatus) { if (!st.err) { n++; sol += a.account.lamports / 1e9; } break; } }
        } catch (e) { say('Could not close empty account for ' + i.mint.slice(0, 6) + ': ' + e.message.slice(0, 120)); }
      }
    }
    if (n) say(`Closed ${n} empty coin accounts and got back ${sol.toFixed(5)} SOL of deposits.`); else say('No empty coin accounts to close.');
  } catch (e) { say('Empty-account cleanup skipped (will retry in 10 min): ' + e.message.slice(0, 150)); setTimeout(closeEmptyAccounts, 10 * 60e3); }
}

// withdraw-v1 (owner Dec 10 10:33-10:36 PM CT "How much would it cost for me to move my wallet back to phantom", "I paused
// buying", "5kxjafoGBadtFPv12qXZVmc7tGiDATAfnYvHfP4vXEfQ", "All of it"): one-time send of the bot wallet's SOL to the owner's
// own Phantom wallet. Only to that one address, only while buying is paused and no trade is open, only by the copy holding
// the trading lock, once per request id (KV). A 0.001 SOL test goes first; the rest goes only after the test confirms.
const WD_TO = '5kxjafoGBadtFPv12qXZVmc7tGiDATAfnYvHfP4vXEfQ';
// withdraw-v2 (owner Dec 11 10:09 PM CT "FemQyu999...pwBd send my available balance to this wallet now please"): the owner's
// newer Phantom account (Solana side of 0x3e96...39dd, noted Dec 11 12:36 AM CT). mode 'free' sends the free SOL only, keeps
// WD_KEEP SOL for selling open trades, and is allowed while trades are open; it pauses buying first (no cash left to buy).
const WD_OK = new Set([WD_TO, 'FemQyu999vt1tqYfpsSpRJF396wmgJB62eANLngepwBd']), WD_KEEP = 0.02e9;
let wdBusy = false;
async function withdrawOnce() {
  if (!LIVE || !started || !unlockedKey || wdBusy) return;
  let req = null; try { req = JSON.parse(fs.readFileSync(`${ROOT}/bot/withdraw.json`, 'utf8')); } catch (e) { return; }
  if (!req?.id || !WD_OK.has(req.to) || now() - Date.parse(req.at || '') > 6 * 3.6e6) return;
  if (!kv || (await kv.get('wd:' + req.id))) return;
  wdBusy = true;
  try {
    if (req.mode === 'free' && !readCtl().paused) setPause('owner withdrawal of the free SOL (' + req.id + ')', 'owner');
    if (!readCtl().paused) { say('[withdraw] waiting: buying is not paused'); return; }
    const open = Object.entries(stateFiles()).filter(([k, v]) => v && (v.pos || v.pendingTx || v.exitPending)).map(([k]) => k);
    if (req.mode === 'free' && Object.values(stateFiles()).some(v => v && (v.pendingTx || v.buying))) { say('[withdraw] waiting: a buy is in flight'); return; }
    if (open.length && req.mode !== 'free') { say('[withdraw] waiting: open trade(s) ' + open.slice(0, 3).join(', ')); return; }
    if ((await kv.get('lock')) !== ME) { say('[withdraw] skipped: this copy does not hold the trading lock'); return; }
    await kv.set('wd:' + req.id, JSON.stringify({startedAt: now()}));
    const {Connection, Keypair, PublicKey, SystemProgram, Transaction} = await import('@solana/web3.js'), bs58 = (await import('bs58')).default;
    const kp = Keypair.fromSecretKey(bs58.decode(unlockedKey)), to = new PublicKey(req.to), me = kp.publicKey.toBase58();
    const conn = new Connection(process.env.HELIUS_URL || process.env.RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
    const sendSol = async lamports => {
      const {blockhash} = await conn.getLatestBlockhash();
      const tx = new Transaction({feePayer: kp.publicKey, recentBlockhash: blockhash}).add(SystemProgram.transfer({fromPubkey: kp.publicKey, toPubkey: to, lamports}));
      const ix = tx.instructions.length === 1 ? tx.instructions[0] : null; // pre-sign check: one plain SOL transfer, from us, to the owner's address
      if (!ix || !ix.programId.equals(SystemProgram.programId) || ix.keys[0].pubkey.toBase58() !== me || ix.keys[1].pubkey.toBase58() !== req.to || !WD_OK.has(req.to)) throw new Error('pre-sign check refused');
      tx.sign(kp); const sig = await conn.sendRawTransaction(tx.serialize());
      for (let k = 0; k < 30; k++) { await new Promise(r => setTimeout(r, 2000)); const st = (await conn.getSignatureStatuses([sig], {searchTransactionHistory: true})).value[0]; if (st?.confirmationStatus) { if (st.err) throw new Error('failed on chain: ' + JSON.stringify(st.err) + ' ' + sig); return sig; } }
      throw new Error('not confirmed after 60 s: ' + sig);
    };
    const bal0 = await conn.getBalance(kp.publicKey);
    say(`[withdraw] bot wallet ${me} has ${(bal0 / 1e9).toFixed(6)} SOL; sending a 0.001 SOL test to ${req.to}`);
    const s1 = await sendSol(1e6);
    say(`[withdraw] TEST SENT 0.001 SOL: https://solscan.io/tx/${s1}`);
    if (req.mode !== 'all' && req.mode !== 'free') { await kv.set('wd:' + req.id, JSON.stringify({done: now(), test: s1})); return; }
    const bal1 = await conn.getBalance(kp.publicKey), amt = req.mode === 'free' ? bal1 - WD_KEEP : bal1 - 5000; // all: leave only the 0.000005 SOL fee; free: keep 0.02 SOL for selling open trades
    if (!(amt > 0)) { say('[withdraw] nothing left to send after the test'); return; }
    const s2 = await sendSol(amt);
    const bal2 = await conn.getBalance(kp.publicKey);
    say(`[withdraw] SENT ${(amt / 1e9).toFixed(6)} SOL (${req.mode}) to ${req.to}: https://solscan.io/tx/${s2} · bot wallet now ${(bal2 / 1e9).toFixed(6)} SOL`);
    await kv.set('wd:' + req.id, JSON.stringify({done: now(), test: s1, all: s2, sol: amt / 1e9}));
  } catch (e) { say('[withdraw] stopped: ' + e.message.slice(0, 200)); }
  finally { wdBusy = false; }
}

// relaysend-v1 (owner Dec 11 12:29-12:30 AM CT "No not kraken move it from the bot wallet" + "Ok" to $30 for the Base bot):
// one-time bridge of SOL from the bot wallet to the Base bot through Relay deposit addresses (plain SOL transfers only).
// Runs only when bot/relaysend.json names this exact recipient (REL_TO, hard-coded), buying is paused and no trade is open.
// Each send is recorded in KV before it goes out, so a restart never sends a leg twice. A $1 test must arrive first.
const REL_TO = '0x3e966131e66edadad16a494be9fc1844c8c439dd'; // owner's new Base/BNB account (owner pasted it Dec 11 12:36 AM CT)
const REL_API = 'https://api.relay.link', SOL_CHAIN = 792703809, BASE_CHAIN = 8453, SOL_NATIVE = '11111111111111111111111111111111';
const REL_CUR = {8453: {USDC: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', ETH: '0x0000000000000000000000000000000000000000'}, 56: {USDT: '0x55d398326f99059fF775485246999027B3197955', BNB: '0x0000000000000000000000000000000000000000'}};
const REL_MAX_USD = 30; // owner's $30 total, test included
let relBusy = false;
async function relaySend() {
  if (!LIVE || !started || !unlockedKey || relBusy || !REL_TO) return;
  let req = null; try { req = JSON.parse(fs.readFileSync(`${ROOT}/bot/relaysend.json`, 'utf8')); } catch (e) { return; }
  if (!req?.id || req.to !== REL_TO || !Array.isArray(req.legs) || now() - Date.parse(req.at || '') > 6 * 3.6e6) return;
  if (!kv) return;
  const key = 'rs:' + req.id; let st = {}; try { st = JSON.parse((await kv.get(key)) || '{}'); } catch (e) {}
  if (st.done || st.stopped) return;
  relBusy = true;
  try {
    if (!readCtl().paused) { say('[relay] waiting: buying is not paused'); return; }
    const open = Object.entries(stateFiles()).filter(([k, v]) => v && (v.pos || v.pendingTx || v.exitPending)).map(([k]) => k);
    if (open.length) { say('[relay] waiting: open trade(s) ' + open.slice(0, 3).join(', ')); return; }
    if ((await kv.get('lock')) !== ME) return;
    const {Connection, Keypair, PublicKey, SystemProgram, Transaction} = await import('@solana/web3.js'), bs58 = (await import('bs58')).default;
    const kp = Keypair.fromSecretKey(bs58.decode(unlockedKey)), me = kp.publicKey.toBase58();
    const conn = new Connection(process.env.HELIUS_URL || process.env.RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
    let solPx = null;
    try { const q = await jupFetch(`/price/v3?ids=${SOL}`, 8, 'relay sol price'); if (q.ok) solPx = Number((await q.json())[SOL]?.usdPrice); } catch (e) {}
    if (!(solPx > 0)) throw new Error('no SOL price');
    const save = async () => kv.set(key, JSON.stringify(st));
    const quote = async (usdAmt, cur, chain) => {
      if (!REL_CUR[chain]?.[cur]) throw new Error('unknown chain/currency ' + chain + '/' + cur);
      const lamports = Math.round(usdAmt / solPx * 1e9);
      const r = await fetch(REL_API + '/quote', {method: 'POST', headers: {'content-type': 'application/json'}, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({user: me, originChainId: SOL_CHAIN, originCurrency: SOL_NATIVE, destinationChainId: chain, destinationCurrency: REL_CUR[chain][cur], recipient: REL_TO, tradeType: 'EXACT_INPUT', amount: String(lamports), useDepositAddress: true, strict: true, refundTo: me})});
      const txt = await r.text(); if (!r.ok) throw new Error('quote HTTP ' + r.status + ': ' + txt.slice(0, 200));
      const j = JSON.parse(txt), dep = (j.steps || []).find(x => x.id === 'deposit');
      const addr = dep?.depositAddress?.address ?? (typeof dep?.depositAddress === 'string' ? dep.depositAddress : null);
      const requestId = dep?.requestId || j.steps?.[0]?.requestId;
      if (typeof addr !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr) || !requestId) throw new Error('quote has no Solana deposit address/request id: ' + txt.slice(0, 300));
      const outAmt = j.details?.currencyOut?.amountFormatted, outUsd = j.details?.currencyOut?.amountUsd, feeUsd = Object.values(j.fees || {}).reduce((a, x) => a + (Number(x?.amountUsd) || 0), 0);
      return {lamports, addr, requestId, outAmt, outUsd, feeUsd, cur, chain};
    };
    const sendSol = async (to, lamports) => {
      const {blockhash} = await conn.getLatestBlockhash();
      const tx = new Transaction({feePayer: kp.publicKey, recentBlockhash: blockhash}).add(SystemProgram.transfer({fromPubkey: kp.publicKey, toPubkey: new PublicKey(to), lamports}));
      const ix = tx.instructions.length === 1 ? tx.instructions[0] : null;
      if (!ix || !ix.programId.equals(SystemProgram.programId) || ix.keys[0].pubkey.toBase58() !== me || ix.keys[1].pubkey.toBase58() !== to || lamports > 0.6e9) throw new Error('pre-sign check refused');
      tx.sign(kp); const sig = await conn.sendRawTransaction(tx.serialize());
      for (let k = 0; k < 30; k++) { await new Promise(r => setTimeout(r, 2000)); const s0 = (await conn.getSignatureStatuses([sig], {searchTransactionHistory: true})).value[0]; if (s0?.confirmationStatus) { if (s0.err) throw new Error('failed on chain: ' + JSON.stringify(s0.err) + ' ' + sig); return sig; } }
      throw new Error('not confirmed after 60 s: ' + sig);
    };
    const status = async rid => { try { const r = await fetch(REL_API + '/intents/status/v3?requestId=' + rid, {signal: AbortSignal.timeout(15000)}); return r.ok ? (await r.json()) : null; } catch (e) { return null; } };
    const legs = [{usd: req.testUsd ?? 1, cur: 'USDC', chain: BASE_CHAIN, test: true}, ...req.legs.map(l => ({chain: BASE_CHAIN, ...l}))];
    if (legs.reduce((a, l) => a + (Number(l.usd) || 0), 0) > REL_MAX_USD + 0.01) throw new Error('legs add up to more than $' + REL_MAX_USD);
    st.legs ||= [];
    for (let i = 0; i < legs.length; i++) {
      const L = legs[i], S0 = st.legs[i] ||= {};
      if (S0.sentAt && !S0.arrived) { // the next leg waits until Relay delivers this one
        const s1 = await status(S0.requestId), s = s1?.status;
        if (s === 'success') { S0.arrived = now(); S0.destTx = s1?.txHashes?.[0] || null; await save(); say(`[relay] leg ${i}${L.test ? ' (test)' : ''} ARRIVED ${S0.destTx || ''}`); continue; }
        if (s === 'refund' || s === 'failure') { st.stopped = now(); await save(); say(`[relay] leg ${i} ${s}: stopping (a refund goes back to the bot wallet)`); return; }
        if (now() - S0.sentAt > 30 * 60e3) { st.stopped = now(); await save(); say(`[relay] leg ${i} not delivered after 30 min (status ${s || 'unknown'}): stopping`); }
        return;
      }
      if (S0.sentAt) continue;
      if (S0.startedAt) { st.stopped = now(); await save(); say(`[relay] leg ${i} was started but not recorded as sent (restart mid-send?): stopping for a manual check`); return; }
      const q = await quote(L.usd, L.cur || 'USDC', L.chain);
      say(`[relay] leg ${i}${L.test ? ' (test)' : ''}: ${(q.lamports / 1e9).toFixed(6)} SOL (~$${L.usd}) -> ${q.outAmt ?? '?'} ${q.cur} on ${q.chain === 56 ? 'BNB Chain' : 'Base'} (~$${q.outUsd ?? '?'}), Relay fees ~$${q.feeUsd.toFixed(2)}, deposit ${q.addr}, request ${q.requestId}`);
      const bal = await conn.getBalance(kp.publicKey); if (bal - q.lamports < 0.003e9) throw new Error('not enough SOL left for fees');
      Object.assign(S0, {startedAt: now(), addr: q.addr, requestId: q.requestId, lamports: q.lamports, outAmt: q.outAmt ?? null, outUsd: q.outUsd ?? null, feeUsd: q.feeUsd}); await save();
      const sig = await sendSol(q.addr, q.lamports);
      S0.sentAt = now(); S0.sig = sig; await save();
      say(`[relay] leg ${i}${L.test ? ' (test)' : ''} SENT: https://solscan.io/tx/${sig}`);
      return; // next round checks arrival first
    }
    st.done = now(); await save(); say('[relay] all legs delivered. Buying stays paused until resume.json.');
  } catch (e) { say('[relay] stopped this round: ' + String(e.message).slice(0, 240)); }
  finally { relBusy = false; }
}
setTimeout(relaySend, 160e3); setInterval(relaySend, 60e3);

// ---- start ----
setup();
await checkWallet();
if (LIVE && walletOk !== true) { say('Live trading is ON but the wallet check did not pass, so no bot will start. Fix BOT_PRIVATE_KEY in Render.'); await new Promise(() => {}); }
say(`Trade transactions go through: ${process.env.HELIUS_URL ? 'Helius (free plan), public servers as backup' : 'public Solana servers'}.`);
say(`Bots starting. Live trading: ${LIVE ? 'ON' : 'off (practice)'}. Memory: ${process.env.KV_URL ? 'on' : 'off'}. Saving to GitHub: ${PUSH ? 'on' : 'off'}.`);
priceLoop();
if (LIVE && !process.env.KV_URL) say('WARNING: live with no memory store, a restart would forget open trades.');
if (process.env.KV_URL) { kv = createClient({url: process.env.KV_URL}); kv.on('error', e => say('memory error: ' + e.message)); await kv.connect(); }
try { await compactKV(); } catch (e) { say('memory compact failed: ' + e.message); }
await takeLock();
if (kv && !LIVE && (await kv.get('mode')) === 'live') { await kv.del('mode'); say('Live trading is off here, so saved memory was cleared (GitHub results are used next time it goes live).'); }
for (const b of ['auto-data', 'bounce-data', 'audit-data', 'dbo-data']) branchDir(b);
await restoreKV();
try { await applyRestorePack(); } catch (e) { say("[restore-pack] failed: " + e.message); }
started = true;
reconcile();
setTimeout(closeEmptyAccounts, 60e3); setInterval(closeEmptyAccounts, 6 * 3.6e6); setTimeout(withdrawOnce, 150e3); setInterval(withdrawOnce, 60e3); // withdraw-v1: after the empty-account close (rent back first)
setInterval(keepLock, 10e3);
setInterval(() => { for (const b of bots.values()) { try { const o = JSON.parse(fs.readFileSync(`${ROOT}/.data/${b.c.branch}/${b.c.file}`, 'utf8')); say(`[${b.c.id}] status: ${o.mode}, ${o.pos ? 'HOLDING $' + o.pos.cost.toFixed(2) : 'no trade'}, ${o.confidence != null ? 'confidence ' + Math.round(o.confidence) + ', ' : ''}${String(o.blocked || o.waiting || '').slice(0, 160)}${o.lastError ? ' | error: ' + String(o.lastError).slice(0, 120) : ''}${o.ready ? ' | ' + o.ready.kind + ' check ' + (o.ready.ok ? 'READY' : 'NOT ready (' + o.ready.stage + ': ' + String(o.ready.why || '').slice(0, 80) + ')') + ' ' + Math.round((Date.now() - o.ready.at) / 60e3) + ' min ago' : ''}`); } catch (e) {} } }, 60e3); // conf1m-v1 (owner Dec 10 9:01 PM CT "Confidence reading should be every minute"): status + confidence line every minute (was 5); file reads only, no API calls
setInterval(() => say(`Price feed: ${Object.keys(prices).length} coins priced, last update ${Math.round((now() - priceAt) / 1000)}s ago (DexScreener backup: ${dsStats.ok}/${dsStats.calls} ok). Coin info: ${Object.values(infoAtMs).filter(t => now() - t < 45e3).length} fresh. Bots running: ${[...bots.values()].filter(b => b.proc).length}/${bots.size}.`), 2 * 60e3);
setInterval(saveKV, 5e3);
setInterval(() => { if (!started) return; checkResume(); reconcile(); }, 60e3); // review default: no 60-s code pull (deploys bring code)
setTimeout(marketHistory, 40e3); setInterval(marketHistory, 5 * 60e3);
// mkt-hot-v1 (owner Dec 11 7:46 AM CT "1 go" = base the market score on the moving coins): every 5 min, the share of the coins
// on Jupiter's hot lists (trending, organic, most traded, 1 h; $1M+ memecoins, no stables/SOL/stocks) that are up this hour.
// Written to audit-data/market-hot-history.json; the bots' market score and "market 40%+" lessons read it (env MKT_HOT=off = old reading).
const HOT_LISTS = ['toptrending/1h', 'toporganicscore/1h', 'toptraded/1h'], NOT_MEME = /^(USDC|USDT|USD1|USDS|PYUSD|USDG|FDUSD|EURC|SOL|WSOL|JITOSOL|MSOL|BSOL|JUPSOL|INF|BNSOL|HSOL|DSOL|CBBTC|WBTC|ZBTC|ETH|WETH|JLP|JUP|JTO|PYTH|RAY|ORCA|W|BONK_STAKED)$/i;
async function marketHot() {
  if (!started) return;
  try {
    const seen = {}, lists = {};
    for (const l of HOT_LISTS) { try { const r = await jupFetch(`/tokens/v2/${l}?limit=100`, 9, 'market hot lists'); const j = r.ok ? await r.json() : null; lists[l] = Array.isArray(j) ? j.length : 'fail ' + r.status; if (Array.isArray(j)) for (const t of j) if (t?.id) seen[t.id] = t; } catch (e) { lists[l] = 'fail'; } }
    const cs = Object.values(seen).filter(t => t.mcap >= 1e6 && t.id !== SOL && !NOT_MEME.test(String(t.symbol || '')) && !/^[A-Z]{1,6}x$/.test(String(t.symbol || '')) && Number.isFinite(Number(t.stats1h?.priceChange)));
    if (cs.length < 15) return;
    const v = cs.map(t => Number(t.stats1h.priceChange)).sort((a, b) => a - b);
    const f = `${branchDir('audit-data')}/market-hot-history.json`; let h = []; try { h = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    h.push({at: now(), n: cs.length, up1h: +(cs.filter(t => Number(t.stats1h.priceChange) > 0).length / cs.length).toFixed(3), med1h: +v[v.length >> 1].toFixed(2), up24: +(cs.filter(t => Number(t.stats24h?.priceChange) > 0).length / cs.length).toFixed(3), lists});
    fs.writeFileSync(f, JSON.stringify(h.filter(x => x.at >= now() - 30 * 864e5)));
  } catch (e) { say('[market-hot] ' + String(e.message).slice(0, 120)); }
}
setTimeout(marketHot, 30e3); setInterval(marketHot, 5 * 60e3);
// FOMO picks (owner Dec 6 9:30 PM CT): PAPER ONLY, never trades. v2 (owner 10:13 PM CT "tons of these coins ... new rules
// for Fomo buying only"): its own wide search, Jupiter's hot lists read every 60 s (hundreds of coins, minus every coin our bots
// already watch or hold), its own looser paper rules (fomo.mjs FP2), prices every 20 s. State: audit-data/fomo2.json
// (the v1 record stays in fomo.json). Nothing here reaches a bot or the wallet.
let FOMO = null, FOMO_SCAN = {picks: [], at: 0}, fomoTick = 0;
let fomoBusy = false;
// fomo-off (owner Dec 7 10:20 PM CT "Just get rid of all"): FOMO paper (main + shadow B) is switched off to free Jupiter
// calls and memory for coin bots. Its record stays saved in audit-data/fomo2.json (archived, not shown). Env FOMO=on restores it.
const FOMO_OFF = process.env.FOMO !== 'on';
setInterval(async () => {
  if (!started || fomoBusy || FOMO_OFF) return; fomoBusy = true;
  const f = `${branchDir('audit-data')}/fomo2.json`;
  try {
    if (!FOMO) { try { FOMO = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { FOMO = {}; } }
    if (!FOMO.b) FOMO.b = {}; if (!FOMO.c) FOMO.c = {}; // C: scale-in version // shadow B: keeps half the best gain once +15%
    if (fomoTick++ % 4 === 0) { // lists every 60 s; prices every 15 s (owner Dec 7 9:45 AM CT "Yes": was 5 s, used 44% of Jupiter calls)
      const rows = [], lists = {};
      for (const l of FOMO2_LISTS) { try { const r = await jupFetch(`/tokens/v2/${l}${l === 'recent' ? '' : '?limit=100'}`, 9, 'fomo lists'); const j = r.ok ? await r.json() : null; lists[l] = Array.isArray(j) ? j.length : 'fail ' + r.status; if (Array.isArray(j)) rows.push(...j); } catch (e) { lists[l] = 'fail'; } }
      if (rows.length) { const ours = new Set([...OWNERS.keys(), ...NEVER_MINTS, ...Object.keys(FOMO.lost || {})]); /* v2.4: past FOMO losers leave the list so the next coin moves up */ FOMO_SCAN = {...rankFomo2(rows, ours), lists, at: now()}; }
    }
    // fix Dec 7 5:50 PM CT: shadow B's own open trades were never priced once A had sold them, so they "vanished" and were booked as total losses
    const picks = FOMO_SCAN.picks || [], ids = [...new Set([...picks.map(p => p.mint), ...Object.keys(FOMO.open || {}), ...Object.keys(FOMO.b?.open || {}), ...Object.keys(FOMO.c?.open || {})])].slice(0, 40), px = {};
    if (ids.length) { const r = await jupFetch(`/price/v3?ids=${ids.join(',')}`, 9, 'fomo paper'); if (r.ok) for (const [m, v] of Object.entries(await r.json())) if (v?.usdPrice) px[m] = v.usdPrice; }
    const B = FOMO.b, Cc = FOMO.c; FOMO.b = FOMO.c = undefined; fomoStep(FOMO, picks, px, now(), FP2); fomoStep(B, picks, px, now(), FP2B); FOMO.b = B; if (Cc) FOMO.c = Cc; /* v2.5: C is now the main version; its short record stays as history */
    fs.writeFileSync(f, JSON.stringify({...FOMO, picks, at: now(), v: FOMO_VERSION, scanAt: FOMO_SCAN.at || null, scanned: FOMO_SCAN.scanned || 0, passed: FOMO_SCAN.passed || 0, blocks: FOMO_SCAN.blocks || {}, lists: FOMO_SCAN.lists || {}}));
  } catch (e) {}
  fomoBusy = false;
}, 15e3);
setInterval(pushAll, 60e3);
setInterval(() => started && !exitBusy() && runAuto(), 5 * 60e3);
setTimeout(runAudit, 3 * 60e3); setInterval(() => started && runAudit(), 2 * 60e3);
setTimeout(walletSnap, 20e3); setInterval(walletSnap, 2 * 60e3);
setTimeout(readWalletFeed, 5e3); setInterval(() => { if (!exitBusy() || !walletFeed || now() - walletFeed.at > 60e3) readWalletFeed().catch(() => {}); }, 30e3);
setTimeout(tradeHistory, 25e3); setInterval(tradeHistory, 60e3);
setInterval(() => !exitBusy() && bounceWatch().catch(e => say('[bounce] ' + e.message)), 60e3);
process.on('SIGTERM', () => {
  say('Stopping: saving everything first.'); started = started && 'stopping';
  for (const id of [...bots.keys()]) stopBot(id);
  if (handedOver) { say('Already handed over to the new copy; exiting without saving (its data is newer).'); setTimeout(() => process.exit(0), 500); return; }
  setTimeout(async () => { started = true; await saveKV(); started = false; pushAll(); try { if (kv && (await kv.get('lock')) === ME) await kv.del('lock'); } catch (e) {} process.exit(0); }, 4000);
});
