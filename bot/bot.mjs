// Practice Scalper: paper-trading bot. FAKE MONEY ONLY.
// No wallet, no private key, no transaction signing. It only reads public prices.
// Runs on GitHub Actions every few minutes, loops for RUN_SECONDS, then saves state.json.
import fs from 'node:fs';

const STATE_FILE = process.argv[2] || 'state.json';
const RUN_SECONDS = Number(process.env.RUN_SECONDS || 270);
const TICK_MS = 15000, SCAN_EVERY = 4; // prices every 15s, look for new coins every minute
const JUP = 'https://lite-api.jup.ag';
const DEX = 'https://api.dexscreener.com';
const START = 300;
export const DEFAULTS = {size:25,maxPos:4,tp:8,sl:6,trail:3,maxHold:30,fee:0.85,netFee:0.03,minLiq:50000,minHolders:1000,minAge:6,maxTop:35,needAudit:true,skipLook:true};
const FAMOUS = ['SOL','USDC','USDT','BONK','WIF','POPCAT','PENGU','TRUMP','MELANIA','FARTCOIN','MEW','BOME','PNUT','GOAT','MOODENG','JUP','AI16Z','CHILLGUY','SPX','GIGA','RAY','PUMP','JIMMY','PUMPCHAN','MOONBOY','BRETT','PEPE','DOGE','SHIB'];

const fresh = () => ({cash:START,pos:[],closed:[],curve:[[Date.now(),START]],fees:0,slip:0,rugs:0,cool:{},reasons:{},scanned:0,log:[],cfg:{...DEFAULTS},tick:0,runs:0,started:Date.now()});
let S;
try { S = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { S = fresh(); }
S.cfg = {...DEFAULTS, ...(S.cfg || {})};

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const now = () => Date.now();
const usd = (v, d = 2) => (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(d);
const sgn = v => (v >= 0 ? '+' : '-') + '$' + Math.abs(v).toFixed(2);
const log = msg => { S.log.unshift([now(), msg]); S.log = S.log.slice(0, 300); console.log(msg); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 10000);
  try { const r = await fetch(url, {signal: ctl.signal, headers: {'accept': 'application/json'}}); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}

function fromJup(t) {
  const s5 = t.stats5m || {};
  const created = t.firstPool?.createdAt || t.createdAt;
  return {
    mint: t.id || t.address, symbol: t.symbol || '?', name: t.name || '', price: num(t.usdPrice),
    liq: num(t.liquidity), mcap: num(t.mcap ?? t.fdv), holders: num(t.holderCount),
    created: created ? Date.parse(created) : null, top10: num(t.audit?.topHoldersPercentage),
    mintOff: t.audit?.mintAuthorityDisabled, freezeOff: t.audit?.freezeAuthorityDisabled,
    verified: !!t.isVerified, organic: t.organicScoreLabel || null,
    ch5: num(s5.priceChange), buyVol: num(s5.buyVolume), sellVol: num(s5.sellVolume),
    traders: num(s5.numTraders ?? ((s5.numBuys || 0) + (s5.numSells || 0)))
  };
}
function fromDex(p) {
  return {
    mint: p.baseToken?.address, symbol: p.baseToken?.symbol || '?', name: p.baseToken?.name || '', price: num(p.priceUsd),
    liq: num(p.liquidity?.usd), mcap: num(p.marketCap ?? p.fdv), holders: null, created: num(p.pairCreatedAt),
    top10: null, verified: false, organic: null, ch5: num(p.priceChange?.m5), buyVol: null, sellVol: null,
    traders: (p.txns?.m5?.buys || 0) + (p.txns?.m5?.sells || 0), buys: p.txns?.m5?.buys || 0, sells: p.txns?.m5?.sells || 0
  };
}

async function discover() {
  try {
    const lists = await Promise.allSettled([
      getJSON(JUP + '/tokens/v2/toptrending/5m?limit=50'),
      getJSON(JUP + '/tokens/v2/toporganicscore/5m?limit=50')
    ]);
    const all = lists.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);
    if (!all.length) throw new Error(lists.map(r => r.reason?.message).filter(Boolean).join(', ') || 'empty');
    const m = new Map(); all.map(fromJup).forEach(t => t.mint && m.set(t.mint, t)); return [...m.values()];
  } catch (e) {
    log('Jupiter scan failed (' + e.message + '), trying DexScreener');
    const boosts = await getJSON(DEX + '/token-boosts/top/v1');
    const mints = [...new Set(boosts.filter(b => b.chainId === 'solana').map(b => b.tokenAddress))].slice(0, 30);
    if (!mints.length) return [];
    const pairs = await getJSON(DEX + '/tokens/v1/solana/' + mints.join(','));
    const best = new Map();
    for (const p of pairs) { const t = fromDex(p); if (!t.mint) continue; const o = best.get(t.mint); if (!o || (t.liq || 0) > (o.liq || 0)) best.set(t.mint, t); }
    return [...best.values()];
  }
}

async function prices(mints) {
  const out = {};
  if (!mints.length) return out;
  try {
    const j = await getJSON(JUP + '/price/v3?ids=' + mints.join(','));
    for (const m of mints) { const p = num(j?.[m]?.usdPrice); if (p) out[m] = p; }
  } catch (e) { log('Jupiter price failed (' + e.message + ')'); }
  const missing = mints.filter(m => !out[m]);
  if (missing.length) {
    try {
      const pairs = await getJSON(DEX + '/tokens/v1/solana/' + missing.join(','));
      const liq = {};
      for (const p of pairs) { const t = fromDex(p); if (t.price && (!liq[t.mint] || (t.liq || 0) > liq[t.mint])) { out[t.mint] = t.price; liq[t.mint] = t.liq || 0; } }
    } catch (e) {}
  }
  return out;
}

// ---------- rug protection ----------
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/0/g, 'O').replace(/1/g, 'I');
function edit1(a, b) {
  if (a === b) return true; if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, d = 0;
  while (i < a.length && j < b.length) { if (a[i] === b[j]) { i++; j++; continue; } if (++d > 1) return false; if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; } }
  return d + (a.length - i) + (b.length - j) <= 1;
}
const symCache = {};
async function copycatCheck(t, pool) {
  const s = norm(t.symbol);
  if (!t.verified && FAMOUS.some(f => s === f || (f.length >= 4 && edit1(s, f)) || (s !== f && f.length >= 4 && s.includes(f)))) return 'Looks like a famous coin';
  const twins = pool.filter(o => o.mint !== t.mint && norm(o.symbol) === s);
  if (!symCache[s]) {
    try { const r = await getJSON(JUP + '/tokens/v2/search?query=' + encodeURIComponent(t.symbol)); symCache[s] = (Array.isArray(r) ? r : []).map(fromJup); }
    catch (e) { symCache[s] = []; }
  }
  twins.push(...symCache[s].filter(o => o.mint !== t.mint && norm(o.symbol) === s));
  if (twins.some(o => (o.liq || 0) > (t.liq || 0) || (o.created && t.created && o.created < t.created) || o.verified)) return 'Copycat: same name as a bigger or older coin';
  return null;
}
function safety(t) {
  const c = S.cfg;
  if (!t.price) return 'No price';
  if ((t.liq ?? 0) < c.minLiq) return 'Liquidity too low';
  if (t.holders == null) return 'Holder count unknown';
  if (t.holders < c.minHolders) return 'Too few holders';
  if (!t.created || (now() - t.created) / 3.6e6 < c.minAge) return 'Too new';
  if (t.top10 != null && t.top10 > c.maxTop) return 'Top wallets hold too much';
  if (c.needAudit && !(t.mintOff === true && t.freezeOff === true)) return 'Mint or freeze still on';
  if (t.organic && String(t.organic).toLowerCase() === 'low') return 'Mostly bot trading';
  return null;
}
function signal(t) {
  if (t.ch5 == null) return 'No recent price data';
  if (t.ch5 < 1) return 'Not moving up';
  if (t.ch5 > 12) return 'Already pumped too far';
  if (t.buyVol != null && t.sellVol != null) { if (t.buyVol < 1.2 * t.sellVol) return 'Not enough buyers'; }
  else if (t.buys != null && t.buys < 1.2 * t.sells) return 'Not enough buyers';
  if ((t.traders ?? 0) < 30) return 'Too few traders';
  return null;
}

// ---------- realistic fills ----------
const impact = (amt, liq) => { const side = Math.max(liq || 0, 1000) / 2; return amt / (side + amt); };
const noise = () => 0.002 + Math.random() * 0.008; // 0.2% to 1.0% extra slippage and delay
function buy(t) {
  const c = S.cfg, spend = Math.min(c.size, S.cash - c.netFee);
  if (spend < 1) return;
  const fee = spend * c.fee / 100, worse = impact(spend, t.liq) + noise();
  const fill = t.price * (1 + worse), qty = (spend - fee) / fill;
  const slipUsd = (spend - fee) * worse / (1 + worse);
  S.cash -= spend + c.netFee; S.fees += fee + c.netFee; S.slip += slipUsd;
  S.pos.push({mint: t.mint, symbol: t.symbol, qty, cost: spend + c.netFee, inCost: fee + c.netFee + slipUsd, entry: fill, last: t.price, peak: t.price, liq: t.liq, at: now(), miss: 0});
  log('BUY ' + t.symbol + ' for ' + usd(spend) + ' (liquidity ' + usd(t.liq, 0) + ')');
}
function sellValue(p, price, crash, fixedNoise) {
  const gross = p.qty * price, worse = Math.min(0.9, impact(gross, crash ? p.liq * 0.3 : p.liq) + (fixedNoise ?? noise()));
  const afterSlip = gross * (1 - worse), fee = afterSlip * S.cfg.fee / 100;
  return {net: afterSlip - fee - S.cfg.netFee, fee: fee + S.cfg.netFee, slip: gross * worse};
}
function sell(p, price, why, crash) {
  const v = sellValue(p, price, crash);
  const out = Math.max(0, v.net);
  S.cash += out; S.fees += v.fee; S.slip += v.slip;
  const pnl = out - p.cost;
  S.closed.unshift({symbol: p.symbol, mint: p.mint, cost: p.cost, out, pnl, costs: v.fee + v.slip + (p.inCost || 0), why, at: now(), held: now() - p.at});
  S.closed = S.closed.slice(0, 1000);
  S.pos = S.pos.filter(x => x !== p); S.cool[p.mint] = now();
  if (crash) S.rugs++;
  log('SELL ' + p.symbol + ' (' + why + '): ' + sgn(pnl));
}

async function manage() {
  if (!S.pos.length) return;
  const px = await prices(S.pos.map(p => p.mint));
  for (const p of [...S.pos]) {
    const price = px[p.mint];
    if (!price) { if (++p.miss >= 40) sell(p, 0, 'No price for 10 min, counted as lost', true); continue; }
    p.miss = 0;
    const drop = price / p.last - 1; p.last = price; p.peak = Math.max(p.peak, price);
    const ch = (price / p.entry - 1) * 100, fromPeak = (price / p.peak - 1) * 100, mins = (now() - p.at) / 60e3, c = S.cfg;
    if (drop <= -0.4) sell(p, price, 'Crashed ' + Math.round(drop * 100) + '% at once (rug?)', true);
    else if (ch >= c.tp) sell(p, price, 'Take profit');
    else if (ch <= -c.sl) sell(p, price, 'Stop loss');
    else if (p.peak / p.entry - 1 >= 0.05 && fromPeak <= -c.trail) sell(p, price, 'Trailing stop');
    else if (mins >= c.maxHold) sell(p, price, 'Time limit');
  }
}
async function scan() {
  const pool = await discover();
  const reasons = {}; const bump = r => reasons[r] = (reasons[r] || 0) + 1;
  const picks = [];
  for (const t of pool) {
    if (S.pos.some(p => p.mint === t.mint)) { bump('Already holding'); continue; }
    if (S.cool[t.mint] && now() - S.cool[t.mint] < 30 * 60e3) { bump('Sold recently'); continue; }
    const bad = safety(t) || signal(t);
    if (bad) { bump(bad); continue; }
    picks.push(t);
  }
  picks.sort((a, b) => (b.liq || 0) - (a.liq || 0));
  for (const t of picks) {
    if (S.pos.length >= S.cfg.maxPos || S.cash < S.cfg.size + S.cfg.netFee) { bump('Passed, but no room or cash'); continue; }
    const cc = S.cfg.skipLook ? await copycatCheck(t, pool) : null;
    if (cc) { bump(cc); continue; }
    bump('Bought'); buy(t);
  }
  S.reasons = reasons; S.scanned = pool.length; S.lastScan = now();
}
function snapshot() {
  // value each open coin at what selling it right now would actually return
  let held = 0;
  for (const p of S.pos) { p.value = Math.max(0, sellValue(p, p.last, false, 0.006).net); held += p.value; }
  S.equity = S.cash + held;
  S.curve.push([now(), +S.equity.toFixed(4)]);
  if (S.curve.length > 4000) S.curve = S.curve.filter((_, i) => i === 0 || i % 2 === 0);
  for (const k of Object.keys(S.cool)) if (now() - S.cool[k] > 60 * 60e3) delete S.cool[k];
}

const save = () => { S.updated = now(); fs.writeFileSync(STATE_FILE, JSON.stringify(S)); };

const end = now() + RUN_SECONDS * 1000;
S.runs = (S.runs || 0) + 1;
let fails = 0;
while (now() < end) {
  const t0 = now();
  try {
    await manage();
    if (S.tick % SCAN_EVERY === 0) await scan();
    S.lastError = null; fails = 0;
  } catch (e) {
    S.lastError = e.message; fails++;
    log('Check failed: ' + e.message);
  }
  S.tick++;
  snapshot(); save();
  const wait = TICK_MS - (now() - t0);
  if (now() + wait >= end) break;
  await sleep(Math.max(0, wait));
}
save();
console.log('Equity', S.equity?.toFixed(2), 'cash', S.cash.toFixed(2), 'open', S.pos.length, 'closed', S.closed.length);
