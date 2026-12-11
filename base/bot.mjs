// BASE memecoin PAPER bot (owner Dec 8 2026: "Ok" to a Base paper bot, "don't affect the main bot at this time").
// Runs inside the free kraken-paper-bot Render service (NOT memebot-live-bots), so it never touches the Solana bots.
// Why not its own free service: Render gives 750 free hours per workspace per month. The Kraken bot already uses ~720,
// and going over suspends EVERY free service in the workspace, the fence assistant included. One process = no extra hours.
//
// PAPER book always runs. REAL money only through live.mjs, and only with BASE_BOT_KEY + BASE_LIVE=on in Render env.
// Real trades copy the paper book's decisions: a paper buy also buys for real (20% of the real account), and when the
// paper book leaves a coin the real position is sold the same cycle.
//
// Data (all free, no keys):
//   GeckoTerminal  - NOT used (Render's shared address gets 429; the live Solana bots need it).
//   DexScreener    - coin list every 15 min (~10 calls) and the 6-hour change; the 6-hour low = our own price record
//                    plus DexScreener's 6-hour change, not candles.
//   DexScreener    - live price, liquidity, market cap, 5-min volume and buys/sells for up to 30 coins, one call per 30 s.
//   honeypot.is    - buy/sell simulation: honeypot, buy tax, sell tax.
//   GoPlus         - contract checks: owner renounced / dangerous powers, open source, holders, LP lock, top holders.
//
// Strategy "base-mom-v1" = the Solana momentum rules (mom-v2 + keephalf-v1), translated to Base:
//   Coin must pass: market cap $1M+, liquidity $50k+, pool 24 h+ old with 24+ hourly candles (1 full day of data),
//     every rug check below.
//   Buy: a runner (price 25%+ over its 6-hour low, up on the day and the hour) breaks its 1-hour high on 2x normal
//     5-min volume with more buys than sells. Estimated round-trip cost must be under 2.5%.
//   Size: 20% of paper equity (min $5), no coin cap, no adds, no averaging down.
//   Stop: 3% under the 15-min low, between -4% and -18%. Never widened.
//   Profit: once up 10%: never give back more than half the best gain (keephalf, floor at least entry +1.5%).
//           once up 20%: 20% trailing stop too. No time exits.
//   Rug exits while holding: honeypot or sell tax over 10% = instant. Price -40% in 10 min = instant.
//     Liquidity down 40%+ from the buy must stay down 10 min (rug10, like Solana).
//   Limits: no new buys after -$10 realized in a CT day; re-buy after a losing sale needs price back above that sale.
//   Costs (paper): pool fee (from the pool name, default 0.3%) + token tax + price impact + 0.3% slippage per side,
//     plus $0.03 Base gas per swap.
import {setTimeout as sleep} from 'node:timers/promises';
import {makeBaseLive} from './live.mjs';

const START = Number(process.env.BASE_START_USD || 100);
const STRAT = 'base-mom-v1';
// Chains (owner Dec 11 12:35 AM CT "Why don't we just add all"): the same rules run per EVM chain, each with its own paper
// book. Real money exists only for Base (live.mjs); BNB Chain is PAPER only until it gets its own real-money code + OK.
const CHAINS = {
  base: {ds: 'base', id: 8453, name: 'Base', key: 'base:paper:v1', tag: 'base', native: '0x4200000000000000000000000000000000000006', nativeSym: 'ETH', gas: 0.03,
    quotes: ['0x4200000000000000000000000000000000000006', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b' /* VIRTUAL */, '0x1111111111166b7fe7bd91427724b487980afc69' /* ZORA */, '0x1bc0c42215582d5a085795f4badbac3ff36d1bcb' /* CLANKER */],
    searches: ['base', 'base meme', 'WETH', 'VIRTUAL', 'ZORA', 'clanker', 'AERO', 'degen'], real: true},
  bsc: {ds: 'bsc', id: 56, name: 'BNB Chain', key: 'bsc:paper:v1', tag: 'bsc', native: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', nativeSym: 'BNB', gas: 0.03,
    quotes: ['0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' /* WBNB */, '0x55d398326f99059ff775485246999027b3197955' /* USDT */, '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d' /* USDC */],
    searches: ['bsc', 'bnb meme', 'four.meme', 'WBNB', 'pancakeswap', 'binance', 'bnb chain meme', 'CAKE'], real: false},
};
const DS = 'https://api.dexscreener.com';
const MIN_MC = 1e6, MIN_LIQ = 50e3, MIN_AGE_H = 24, MAX_TAX = 5, SLIP = 0.003, MAX_RT_COST = 2.5;
const SIZE_PCT = 0.20, DAY_LOSS = 10, WATCH_N = 25;
// Owner plans (Dec 11 12:24 AM CT): buy a named coin on a retest of a market cap, with its own exits. PAPER ONLY here
// (real money for plans is not built). TAG (Tagger) 0x208b...2025: buy ~$18 when MC comes back to $81.9M, stop -10%,
// sell half at $90M MC, rest on a 7% trail from the best price, or all at $97M MC. The order is valid 24 h.
// BASE_PLANS (JSON array) replaces this list.
const PLANS = (() => { try { if (process.env.BASE_PLANS) return JSON.parse(process.env.BASE_PLANS); } catch (e) {}
  return [{id: 'tag-retest-1', addr: '0x208bf3e7da9639f1eaefa2de78c23396b0682025', sym: 'TAG', buyMc: 81.9e6, usd: 18, stopPct: 10, halfMc: 90e6, trailPct: 7, allMc: 97e6, from: Date.parse('2026-12-11T06:24:00Z'), hours: 24}]; })();
const SKIP = new Set(['WBNB', 'BNB', 'BUSD', 'FDUSD', 'USD1', 'BTCB', 'CAKE', 'WETH', 'ETH', 'USDC', 'USDBC', 'DAI', 'USDT', 'CBETH', 'WSTETH', 'CBBTC', 'WBTC', 'EURC', 'USDS', 'USDE', 'SUSDE', 'RETH', 'EZETH', 'WEETH', 'LBTC', 'TBTC']);
const DEAD = new Set(['', '0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead']);

const now = () => Date.now();
const r2 = x => Math.round(x * 100) / 100;
const ct = (t = now()) => new Date(t).toLocaleString('en-US', {timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}) + ' CT';
const dayKey = (t = now()) => new Date(t).toLocaleDateString('en-US', {timeZone: 'America/Chicago'});
const fmtMc = v => !v ? '?' : v >= 1e9 ? '$' + r2(v / 1e9) + 'B' : v >= 1e6 ? '$' + r2(v / 1e6) + 'M' : '$' + Math.round(v / 1e3) + 'K';

export function startBase({kvCmd, onLog = () => {}, autostart = true, gapScale = 1, chain = 'base'} = {}) {
  const CH = CHAINS[chain], KEY = CH.key, GAS = CH.gas;
  let S = {strat: STRAT, startUsd: START, cash: START, pos: {}, closed: [], equity: [], lastSell: {}, day: {key: dayKey(), realized: 0}, log: [], startedAt: now(), real: null};
  const realBook = () => (S.real ||= {pos: {}, closed: [], fails: {}, day: {key: dayKey(), realized: 0, startEq: null}});
  let ethUsd = 0, dirty = false;
  const WETH = CH.native;
  const coins = {};   // addr -> {sym, pool, poolFee, ageH, mc, liq, price, m5vol, h1vol, buys5, sells5, ch1, ch24, series:[[t,p]], h1:{t,c}, safe:{t,ok,why,sellTax,buyTax,...}}
  const st = {gt: 0, gtErr: 0, ds: 0, dsErr: 0, hp: 0, gp: 0, lastPrices: 0, lastDiscover: 0, kv: '', err: ''};
  const say = m => { const l = `${ct()} ${m}`; console.log(`[${CH.tag}] ` + m); S.log.unshift(l); S.log.length = Math.min(S.log.length, 80); onLog(l); };
  const live = CH.real ? makeBaseLive({say}) : {on: () => false, paused: () => false, keyOk: false, address: null, acct: {}, refresh: async () => ({}), buy: async () => { throw new Error('no real money on ' + CH.name); }, sell: async () => { throw new Error('no real money on ' + CH.name); }};

  // ---------- HTTP: one queue per provider, with spacing ----------
  const q = {};
  function getJson(name, url, gapMs) {
    const run = async () => {
      await sleep(gapMs * gapScale);
      const res = await fetch(url, {signal: AbortSignal.timeout(15000), headers: {accept: 'application/json', 'user-agent': 'paper-bot/1'}});
      if (res.status === 429) throw new Error(name + ' 429');
      if (!res.ok) throw new Error(`${name} ${res.status}`);
      return res.json();
    };
    const p = (q[name] || Promise.resolve()).then(run, run);
    q[name] = p.catch(() => {});
    return p;
  }

  // ---------- discovery ----------
  // Coin list from DexScreener only (GeckoTerminal refuses Render's shared address: 429 on Dec 8, and the live Solana
  // bots need it more). Sources: boosted/top/latest Base tokens, Base WETH and USDC pools, and a "base" search.
  // Then one batch lookup per 30 coins for market cap, liquidity, age and volume.
  async function discover() {
    const ds = path => { st.ds++; return getJson('ds', DS + path, 1100).catch(e => { st.dsErr++; st.err = 'discover: ' + e.message; return null; }); };
    const cand = new Set();
    for (const path of ['/token-boosts/top/v1', '/token-boosts/latest/v1', '/token-profiles/latest/v1']) {
      const j = await ds(path); for (const x of Array.isArray(j) ? j : []) if (x.chainId === CH.ds && x.tokenAddress) cand.add(x.tokenAddress.toLowerCase());
    }
    const QUOTES = CH.quotes;
    for (const path of [...QUOTES.map(q => `/token-pairs/v1/${CH.ds}/${q}`), ...CH.searches.map(q => '/latest/dex/search?q=' + encodeURIComponent(q))]) {
      const j = await ds(path); const arr = Array.isArray(j) ? j : j?.pairs || [];
      for (const p of arr) if (p.chainId === CH.ds) for (const t of [p.baseToken, p.quoteToken]) if (t?.address) cand.add(t.address.toLowerCase());
    }
    for (const a of QUOTES) cand.delete(a);
    const list = [...cand].slice(0, 300), best = {};
    for (let i = 0; i < list.length; i += 30) {
      const arr = await ds(`/tokens/v1/${CH.ds}/${list.slice(i, i + 30).join(',')}`);
      for (const p of Array.isArray(arr) ? arr : []) {
        const addr = (p.baseToken?.address || '').toLowerCase(), sym = p.baseToken?.symbol || '?';
        if (!list.includes(addr) || SKIP.has(sym.toUpperCase())) continue;
        const labels = (p.labels || []).join(' ');
        const c = {addr, sym, pool: p.pairAddress, poolFee: /v3|v4|CL/i.test(labels) ? 0.5 : 0.3, liq: p.liquidity?.usd || 0, mc: p.marketCap || p.fdv || 0, ageH: p.pairCreatedAt ? (now() - p.pairCreatedAt) / 36e5 : 0, vol24: p.volume?.h24 || 0};
        const oldest = Math.max(c.ageH, best[addr]?.ageH || 0);   // a coin's age = its oldest pool, not its newest
        if (!best[addr] || c.liq > best[addr].liq) best[addr] = c;
        best[addr].ageH = oldest;
      }
    }
    if (!Object.keys(best).length) { say('Coin list unavailable (' + st.err + '), retrying in 5 min'); return; }
    const ok = Object.values(best).filter(c => c.mc >= MIN_MC && c.liq >= MIN_LIQ && c.ageH >= MIN_AGE_H).sort((a, b) => b.vol24 - a.vol24).slice(0, WATCH_N);
    const all = Object.values(best), nMc = all.filter(c => c.mc >= MIN_MC).length, nLiq = all.filter(c => c.mc >= MIN_MC && c.liq >= MIN_LIQ).length;
    st.funnel = `${list.length} found, ${all.length} priced, ${nMc} at $1M+ MC, ${nLiq} with $50k+ liquidity, ${ok.length} 1 day+ old`;
    const keep = new Set([...ok.map(c => c.addr), ...Object.keys(S.pos), ...Object.keys(S.real?.pos || {}), ...PLANS.map(x => x.addr.toLowerCase())]);
    for (const a of Object.keys(coins)) if (!keep.has(a)) delete coins[a];
    for (const c of ok) coins[c.addr] = Object.assign(coins[c.addr] || {series: []}, {sym: c.sym, pool: c.pool, poolFee: c.poolFee, ageH: c.ageH, mc: c.mc, liq: c.liq});
    st.lastDiscover = now();
    say(`Watching ${Object.keys(coins).length} ${CH.name} coins (${st.funnel}): ${ok.slice(0, 12).map(c => c.sym).join(', ')}${ok.length > 12 ? '…' : ''}`);
  }

  // ---------- live prices (DexScreener, one call for up to 30 coins) ----------
  async function prices() {
    const addrs = Object.keys(coins).slice(0, 30); if (!addrs.length) return;
    let arr;
    try { st.ds++; arr = await getJson('ds', `${DS}/tokens/v1/${CH.ds}/${[...addrs.slice(0, 29), WETH].join(',')}`, 1000); } catch (e) { st.dsErr++; st.err = 'prices: ' + e.message; return; }
    const best = {};
    for (const p of Array.isArray(arr) ? arr : []) {
      const a = (p.baseToken?.address || '').toLowerCase();
      if (a === WETH && (p.liquidity?.usd || 0) > 1e6 && +p.priceUsd > 0 && /USD/.test(p.quoteToken?.symbol || '')) ethUsd = +p.priceUsd;
      if (!coins[a]) continue;
      if (!best[a] || (p.liquidity?.usd || 0) > (best[a].liquidity?.usd || 0)) best[a] = p;
    }
    const t = now();
    for (const [a, p] of Object.entries(best)) {
      const c = coins[a], price = +p.priceUsd; if (!(price > 0)) continue;
      Object.assign(c, {price, liq: p.liquidity?.usd || c.liq, mc: p.marketCap || p.fdv || c.mc, m5vol: p.volume?.m5 || 0, h1vol: p.volume?.h1 || 0,
        buys5: p.txns?.m5?.buys || 0, sells5: p.txns?.m5?.sells || 0, ch1: p.priceChange?.h1 ?? null, ch6: p.priceChange?.h6 ?? null, ch24: p.priceChange?.h24 ?? null, born: p.pairCreatedAt || c.born, pt: t});
      c.series.push([t, price]); while (c.series.length && t - c.series[0][0] > 375 * 60e3) c.series.shift();
    }
    st.lastPrices = t;
  }

  // ---------- rug checks: honeypot.is + GoPlus, cached 60 min (10 min while holding) ----------
  async function safety(addr, maxAgeMs = 60 * 60e3) {
    const c = coins[addr]; if (c.safe && now() - c.safe.t < maxAgeMs) return c.safe;
    const why = []; let buyTax = 0, sellTax = 0, hp = null, gp = null;
    try { st.hp++; hp = await getJson('hp', `https://api.honeypot.is/v2/IsHoneypot?address=${addr}&chainID=${CH.id}`, 1500); } catch (e) { why.push('honeypot check failed'); }
    try { st.gp++; const j = await getJson('gp', `https://api.gopluslabs.io/api/v1/token_security/${CH.id}?contract_addresses=${addr}`, 2500); gp = j.result?.[addr] || null; if (!gp) why.push('no contract data'); } catch (e) { why.push('contract check failed'); }
    if (hp) {
      if (hp.honeypotResult?.isHoneypot) why.push('honeypot (cannot sell)');
      if (hp.simulationSuccess === false) why.push('sell simulation failed');
      buyTax = +(hp.simulationResult?.buyTax || 0); sellTax = +(hp.simulationResult?.sellTax || 0);
    }
    let holders = 0, top10 = 0, lpLocked = null, owner = '';
    if (gp) {
      buyTax = Math.max(buyTax, +(gp.buy_tax || 0) * 100); sellTax = Math.max(sellTax, +(gp.sell_tax || 0) * 100);
      if (gp.is_honeypot === '1') why.push('honeypot (GoPlus)');
      if (gp.is_open_source === '0') why.push('contract not open source');
      owner = (gp.owner_address || '').toLowerCase();
      const ownerLive = !DEAD.has(owner);
      for (const [k, label] of [['is_mintable', 'owner can mint'], ['hidden_owner', 'hidden owner'], ['can_take_back_ownership', 'can take back ownership'], ['owner_change_balance', 'owner can change balances'], ['transfer_pausable', 'transfers can be paused'], ['is_blacklisted', 'has a blacklist'], ['slippage_modifiable', 'tax can be changed'], ['cannot_sell_all', 'cannot sell all'], ['selfdestruct', 'self-destruct'], ['is_proxy', 'upgradeable proxy']])
        if (gp[k] === '1' && (ownerLive || ['hidden_owner', 'can_take_back_ownership', 'cannot_sell_all', 'selfdestruct'].includes(k))) why.push(label);
      if (ownerLive && gp.is_mintable === '1') why.push('owner not renounced');
      holders = +(gp.holder_count || 0); if (holders && holders < 500) why.push(`only ${holders} holders`);
      const lpAddrs = new Set((gp.dex || []).map(d => (d.pair || '').toLowerCase()));
      top10 = (gp.holders || []).filter(h => h.is_contract !== 1 && !lpAddrs.has((h.address || '').toLowerCase()) && !DEAD.has((h.address || '').toLowerCase())).slice(0, 10).reduce((s, h) => s + (+h.percent || 0), 0) * 100;
      if (top10 > 30) why.push(`top 10 wallets hold ${Math.round(top10)}%`);
      if (Array.isArray(gp.lp_holders) && gp.lp_holders.length) {
        lpLocked = gp.lp_holders.reduce((s, h) => s + ((h.is_locked === 1 || DEAD.has((h.address || '').toLowerCase())) ? +h.percent || 0 : 0), 0) * 100;
        if (lpLocked < 80) why.push(`only ${Math.round(lpLocked)}% of liquidity locked`);
      } else if ((c.liq || 0) < 150e3) why.push('liquidity lock unknown (v3/v4 pool) and liquidity under $150k');
    }
    if (buyTax > MAX_TAX || sellTax > MAX_TAX) why.push(`tax ${r2(buyTax)}% buy / ${r2(sellTax)}% sell`);
    return (c.safe = {t: now(), ok: why.length === 0, why, buyTax, sellTax, holders, top10: Math.round(top10), lpLocked: lpLocked == null ? null : Math.round(lpLocked), renounced: DEAD.has(owner), honeypot: !!(hp?.honeypotResult?.isHoneypot || gp?.is_honeypot === '1'), hard: !!(hp?.honeypotResult?.isHoneypot || gp?.is_honeypot === '1' || sellTax > 10)});
  }

  // ---------- paper costs ----------
  const impact = (c, usd) => c.liq > 0 ? (2 * usd / c.liq) * 100 : 5;          // % for a constant-product pool (both sides of liquidity)
  const sideCost = (c, usd, tax) => (c.poolFee || 0.3) + tax + impact(c, usd) + SLIP * 100;
  const equity = () => S.cash + Object.entries(S.pos).reduce((s, [a, p]) => s + valueNow(a, p), 0);
  function valueNow(a, p) { const c = coins[a] || {}; const price = c.price || p.last || p.entry; const gross = p.qty * price; return Math.max(0, gross * (1 - sideCost({...c, liq: c.liq || p.liq}, gross, c.safe?.sellTax || 0) / 100) - GAS); }

  // ---------- buy check ----------
  const sig = {};
  async function check(addr) {
    const c = coins[addr]; if (!c.price || S.pos[addr] || PLANS.some(x => x.addr.toLowerCase() === addr)) return;
    const out = (stage, extra = {}) => (sig[addr] = {sym: c.sym, mc: c.mc, price: c.price, stage, ...extra, t: now()});
    if (c.mc < MIN_MC) return out('market cap under $1M');
    if (c.liq < MIN_LIQ) return out('liquidity under $50k');
    const span = c.series.length ? now() - c.series[0][0] : 0;
    if (span < 55 * 60e3) return out(`warming up (${Math.round(span / 60e3)} of 55 min of prices)`);
    const prior = c.series.filter(([t]) => t < now() - 60e3);
    const hi1h = Math.max(...prior.map(x => x[1]));
    const volOk = c.h1vol > 0 && c.m5vol >= 2 * c.h1vol / 12, buyOk = c.buys5 > c.sells5;
    const upOk = (c.ch1 ?? -1) > 0 && (c.ch24 ?? -1) > 0;
    if (!(c.price > hi1h)) return out('waiting for a break of the 1-hour high', {hi1h});
    if (!upOk) return out('not up on the hour and the day');
    if (!volOk) return out('5-min volume under 2x normal');
    if (!buyOk) return out('more sellers than buyers (5 min)');
    if ((c.ageH || 0) < MIN_AGE_H) return out('coin under 1 day old');
    if (c.ch6 == null) return out('no 6-hour data');
    const low6 = Math.min(c.price / (1 + c.ch6 / 100), ...c.series.filter(([t]) => t > now() - 6 * 36e5).map(x => x[1]));
    if (!(c.price >= 1.25 * low6)) return out(`not a runner (only ${r2((c.price / low6 - 1) * 100)}% over 6-h low)`);
    const ls = S.lastSell[addr]; if (ls && ls.pnl < 0 && c.price <= ls.price) return out('re-buy needs price above the last losing sale');
    if (dayKey() !== S.day.key) S.day = {key: dayKey(), realized: 0};
    if (S.day.realized <= -DAY_LOSS) return out(`daily loss stop ($${DAY_LOSS}) hit, no new buys until midnight CT`);
    const s = await safety(addr); if (!s.ok) return out('rug check: ' + s.why.join('; '));
    const eq = equity(), usd = Math.min(S.cash, eq * SIZE_PCT); if (usd < 5) return out('not enough paper cash');
    const rt = sideCost(c, usd, s.buyTax) + sideCost(c, usd, s.sellTax) + 2 * GAS / usd * 100;
    if (rt > MAX_RT_COST) return out(`round-trip cost ${r2(rt)}% over ${MAX_RT_COST}%`);
    // buy
    const fill = c.price * (1 + sideCost(c, usd, s.buyTax) / 100), qty = (usd - GAS) / fill;
    const low15 = Math.min(...c.series.filter(([t]) => t > now() - 15 * 60e3).map(x => x[1]));
    const stop = Math.min(c.price * 0.96, Math.max(c.price * 0.82, low15 * 0.97));
    S.cash -= usd;
    S.pos[addr] = {sym: c.sym, pool: c.pool, at: now(), entry: c.price, fill, qty, cost: usd, stop, stop0: stop, hi: c.price, liq: c.liq, liq0: c.liq, mc0: c.mc, last: c.price, rug: null};
    out('BOUGHT');
    say(`PAPER BUY ${c.sym} at ${fmtMc(c.mc)} MC ($${c.price.toPrecision(4)}), $${r2(usd)}; stop ${r2((stop / c.price - 1) * 100)}%; round-trip cost ~${r2(rt)}%`);
    await realBuy(addr, c);
  }

  // ---------- REAL money (copies the paper book; see live.mjs) ----------
  const realValue = (a, p) => { const c = coins[a] || {}; const price = c.price || p.last || 0; const gross = Number(p.qty) / 10 ** p.decimals * price; return Math.max(0, gross * (1 - sideCost({...c, liq: c.liq || 1e6}, gross, c.safe?.sellTax || 0) / 100)); };
  const realEquity = () => (live.acct.usdc || 0) + Object.entries(realBook().pos).reduce((s, [a, p]) => s + realValue(a, p), 0);
  function realDay() { const R = realBook(); if (R.day.key !== dayKey()) R.day = {key: dayKey(), realized: 0, startEq: null}; if (R.day.startEq == null && live.acct.usdc != null) R.day.startEq = realEquity(); return R.day; }
  async function realBuy(addr, c, fixedUsd = null) {
    if (!live.on()) return; if (live.paused()) return say(`REAL buy of ${c.sym} skipped: new buys paused (BASE_PAUSE=on)`);
    const R = realBook(); if (R.pos[addr]) return;
    await live.refresh(); const d = realDay(), eq = realEquity();
    if (d.realized <= -DAY_LOSS) return say(`REAL buy of ${c.sym} skipped: real daily loss stop ($${DAY_LOSS}) hit`);
    if (d.startEq && eq < d.startEq * 0.40) return say(`REAL buy of ${c.sym} skipped: account down 60%+ today (breaker)`);
    const usd = Math.min(live.acct.usdc || 0, fixedUsd ?? eq * SIZE_PCT);
    if (usd < 2) return say(`REAL buy of ${c.sym} skipped: only $${r2(live.acct.usdc || 0)} USDC in the bot wallet`);
    try {
      const b = await live.buy(addr, usd, ethUsd);
      R.pos[addr] = {sym: c.sym, at: now(), qty: b.qty, decimals: b.decimals, cost: b.usdIn + b.feeUsd, usdIn: b.usdIn, entry: c.price, mc0: c.mc, last: c.price, hash: b.hash};
      dirty = true;
      say(`REAL BUY ${c.sym} at ${fmtMc(c.mc)} MC ($${c.price.toPrecision(4)}): $${r2(b.usdIn)} USDC, gas $${r2(b.feeUsd)}, route cost ${b.routeLossPct}%. tx ${b.hash}`);
    } catch (e) { say(`REAL BUY ${c.sym} FAILED: ${e.message}`); }
  }
  async function realSync() {
    const R = realBook();
    for (const [addr, p] of Object.entries(R.pos)) {
      if (coins[addr]?.price) p.last = coins[addr].price;
      if (S.pos[addr]) continue;                       // paper still holds it: keep holding
      const why = (S.closed.find(x => x.addr === addr) || {}).why || 'paper book left the coin';
      const fk = addr + ':' + dayKey(); R.fails[fk] ||= 0; if (R.fails[fk] >= 12) continue;
      try {
        const r = await live.sell(addr, /^(rug|crash)/.test(why) ? 1000 : 300, ethUsd);
        const got = r.usdOut - r.feeUsd, pnl = got - p.cost; delete R.pos[addr]; dirty = true;
        realDay().realized += pnl;
        R.closed.unshift({sym: p.sym, addr, at: p.at, out: now(), mc0: p.mc0, mc1: coins[addr]?.mc || null, cost: r2(p.cost), got: r2(got), pnl: r2(pnl), pct: r2((got / p.cost - 1) * 100), why, hash: r.hash});
        R.closed.length = Math.min(R.closed.length, 150);
        say(`REAL SELL ${p.sym}${r.empty ? ' (wallet already empty)' : ''}: ${why}; ${pnl >= 0 ? '+' : ''}$${r2(pnl)}. tx ${r.hash || '-'}`);
      } catch (e) { R.fails[fk]++; say(`REAL SELL ${p.sym} failed (try ${R.fails[fk]} of 12 today): ${e.message}`); }
    }
    for (const k of Object.keys(R.fails)) if (!k.endsWith(':' + dayKey())) delete R.fails[k];
  }

  // ---------- manage open trades ----------
  async function manage(addr) {
    const p = S.pos[addr], c = coins[addr]; if (!c || !c.price) return;
    if (p.plan) return planManage(addr);
    p.last = c.price; p.liq = c.liq; p.hi = Math.max(p.hi, c.price);
    const peak = (p.hi / p.entry - 1) * 100;
    if (peak >= 10) p.stop = Math.max(p.stop, p.entry * (1 + Math.max(1.5, peak / 2) / 100));   // keephalf + break-even floor
    if (peak >= 20) p.stop = Math.max(p.stop, p.hi * 0.80);                                    // 20% trail
    let why = null;
    if (c.price <= p.stop) why = p.stop > p.entry ? 'profit floor/trail' : 'stop';
    const ten = c.series.filter(([t]) => t > now() - 10 * 60e3).map(x => x[1]);
    if (!why && ten.length && c.price <= Math.max(...ten) * 0.60) why = 'crash: -40% in 10 min';
    if (!why && now() - (c.safe?.t || 0) > 10 * 60e3) { try { const s = await safety(addr, 10 * 60e3); if (s.hard) why = 'rug: ' + s.why.join('; '); } catch {} }
    if (!why) {
      if (c.liq < p.liq0 * 0.60) { p.rug ||= now(); if (now() - p.rug >= 10 * 60e3) why = `rug: liquidity down ${Math.round((1 - c.liq / p.liq0) * 100)}% for 10 min`; }
      else p.rug = null;
    }
    if (why) sell(addr, why);
  }
  // ---------- owner plans (paper) ----------
  async function planSetup() {
    S.plans ||= {};
    for (const P of PLANS) {
      const a = P.addr.toLowerCase(), ps = (S.plans[P.id] ||= {state: 'waiting', at: now()});
      if (!ps.chain) {
        try { st.ds++; const j = await getJson('ds', `${DS}/latest/dex/tokens/${a}`, 1100); const pairs = (j?.pairs || []).sort((x, y) => (y.liquidity?.usd || 0) - (x.liquidity?.usd || 0));
          const chains = [...new Set(pairs.map(x => x.chainId))], top = pairs[0];
          ps.chain = top?.chainId || 'not found'; ps.info = top ? {name: top.baseToken?.name, sym: top.baseToken?.symbol, isBase: (top.baseToken?.address || '').toLowerCase() === a, dex: top.dexId, pool: top.pairAddress, mc: top.marketCap || top.fdv, liq: top.liquidity?.usd, ageH: top.pairCreatedAt ? r2((now() - top.pairCreatedAt) / 36e5) : null, price: top.priceUsd, chains, pools: pairs.length} : null;
          say(`PLAN ${P.sym}: contract ${a} is on ${chains.join(', ') || 'no chain DexScreener knows'}${top ? `; biggest pool ${top.dexId} ${top.baseToken?.symbol}/${top.quoteToken?.symbol}, name "${top.baseToken?.name}", MC ${fmtMc(top.marketCap || top.fdv)}, liquidity $${Math.round(top.liquidity?.usd || 0).toLocaleString()}, pool ${ps.info.ageH} h old, ${pairs.length} pools` : ''}`);
        } catch (e) { say(`PLAN ${P.sym}: lookup failed (${e.message}), retrying`); continue; }
      }
      if (ps.chain === CH.ds && !coins[a]) coins[a] = {series: [], sym: P.sym, mc: ps.info?.mc, liq: ps.info?.liq, ageH: ps.info?.ageH, pool: ps.info?.pool, poolFee: 0.3};
      if (ps.chain === CH.ds && !ps.safeLogged) { try { const sf = await safety(a); ps.safeLogged = 1; ps.safe = {ok: sf.ok, why: sf.why, holders: sf.holders, top10: sf.top10, buyTax: sf.buyTax, sellTax: sf.sellTax, lpLocked: sf.lpLocked};
        say(`PLAN ${P.sym} checks: ${sf.holders || '?'} holders, top 10 wallets ${sf.top10}%, tax ${r2(sf.buyTax)}%/${r2(sf.sellTax)}%, liquidity locked ${sf.lpLocked ?? '?'}%${sf.why.length ? '; flags: ' + sf.why.join('; ') : '; no rug flags'}`); } catch (e) {} }
    }
  }
  async function planCheck() {
    for (const P of PLANS) {
      const a = P.addr.toLowerCase(), ps = S.plans?.[P.id], c = coins[a]; if (!ps || ps.chain !== CH.ds || !c?.price || !c.mc) continue;
      if (ps.state !== 'waiting' || S.pos[a]) continue;
      if (now() > P.from + P.hours * 36e5) { ps.state = 'expired'; say(`PLAN ${P.sym}: no retest to ${fmtMc(P.buyMc)} within ${P.hours} h, order expired`); dirty = true; continue; }
      if (c.mc > P.buyMc) { ps.wait = `waiting: MC ${fmtMc(c.mc)}, buys at ${fmtMc(P.buyMc)} or lower`; continue; }
      if (c.safe?.hard) { ps.wait = 'skipped: rug flag ' + c.safe.why.join('; '); continue; }
      const usd = Math.min(S.cash, P.usd); if (usd < 5) { ps.wait = 'not enough paper cash'; continue; }
      const fill = c.price * (1 + sideCost(c, usd, c.safe?.buyTax || 0) / 100), qty = (usd - GAS) / fill;
      S.cash -= usd; S.pos[a] = {sym: P.sym, pool: c.pool, at: now(), entry: c.price, fill, qty, cost: usd, stop: c.price * (1 - P.stopPct / 100), stop0: c.price * (1 - P.stopPct / 100), hi: c.price, liq: c.liq, liq0: c.liq, mc0: c.mc, last: c.price, rug: null, plan: P.id, half: false};
      ps.state = 'holding'; ps.boughtAt = now(); dirty = true;
      await realBuy(a, c, P.usd);
      say(`PLAN PAPER BUY ${P.sym} at ${fmtMc(c.mc)} MC ($${c.price.toPrecision(4)}), $${r2(usd)}; stop -${P.stopPct}%, half at ${fmtMc(P.halfMc)}, rest ${P.trailPct}% trail or all at ${fmtMc(P.allMc)}`);
    }
  }
  function planManage(addr) {
    const p = S.pos[addr], c = coins[addr], P = PLANS.find(x => x.id === p.plan); if (!P) return;
    p.last = c.price; p.liq = c.liq; p.hi = Math.max(p.hi, c.price);
    if (p.half) p.stop = Math.max(p.stop, p.hi * (1 - P.trailPct / 100));
    let why = null;
    if (c.mc >= P.allMc) why = `target ${fmtMc(P.allMc)} MC reached`;
    else if (c.price <= p.stop) why = p.half ? `${P.trailPct}% trail after the half sale` : `stop -${P.stopPct}%`;
    else if (!p.half && c.mc >= P.halfMc) {
      const got = valueNow(addr, {...p, qty: p.qty / 2}), costHalf = p.cost / 2, pnl = got - costHalf;
      p.qty /= 2; p.cost -= costHalf; p.half = true; S.cash += got; S.day.realized += pnl; dirty = true;
      S.closed.unshift({sym: p.sym, addr, at: p.at, out: now(), mc0: p.mc0, mc1: c.mc, entry: p.entry, exit: c.price, cost: r2(costHalf), got: r2(got), pnl: r2(pnl), pct: r2((got / costHalf - 1) * 100), peak: r2((p.hi / p.entry - 1) * 100), why: `plan: half at ${fmtMc(P.halfMc)} MC`});
      say(`PLAN PAPER SELL HALF ${p.sym} at ${fmtMc(c.mc)} MC: ${pnl >= 0 ? '+' : ''}$${r2(pnl)}; rest trails ${P.trailPct}%`);
      const R = realBook(), rp = R.pos[addr];
      if (rp && live.on() && !rp.half) live.sell(addr, 300, ethUsd, 0.5).then(r => { const got = r.usdOut - r.feeUsd, ch = rp.cost / 2, pl = got - ch; rp.cost -= ch; rp.qty = String(BigInt(rp.qty) / 2n); rp.half = true; realDay().realized += pl; dirty = true;
        R.closed.unshift({sym: rp.sym, addr, at: rp.at, out: now(), mc0: rp.mc0, mc1: c.mc, cost: r2(ch), got: r2(got), pnl: r2(pl), pct: r2((got / ch - 1) * 100), why: 'plan: half', hash: r.hash});
        say(`REAL SELL HALF ${rp.sym}: ${pl >= 0 ? '+' : ''}$${r2(pl)}. tx ${r.hash}`); }).catch(e => say(`REAL SELL HALF ${rp.sym} failed: ${e.message}`));
      return;
    }
    if (why) { if (S.plans?.[P.id]) S.plans[P.id].state = 'done'; sell(addr, 'plan: ' + why); }
  }
  function sell(addr, why) {
    const p = S.pos[addr], c = coins[addr] || {}; const got = valueNow(addr, p);
    const pnl = got - p.cost; S.cash += got; delete S.pos[addr];
    if (dayKey() !== S.day.key) S.day = {key: dayKey(), realized: 0};
    S.day.realized += pnl;
    S.lastSell[addr] = {price: p.last, t: now(), pnl};
    S.closed.unshift({sym: p.sym, addr, at: p.at, out: now(), mc0: p.mc0, mc1: c.mc || null, entry: p.entry, exit: p.last, cost: r2(p.cost), got: r2(got), pnl: r2(pnl), pct: r2((got / p.cost - 1) * 100), peak: r2((p.hi / p.entry - 1) * 100), why});
    S.closed.length = Math.min(S.closed.length, 200);
    say(`PAPER SELL ${p.sym} at ${fmtMc(c.mc)} MC ($${(p.last || 0).toPrecision(4)}): ${why}; ${pnl >= 0 ? '+' : ''}$${r2(pnl)} (${r2((got / p.cost - 1) * 100)}%)`);
  }

  // ---------- save / load (shared free KV: one small key, skipped when the store is over 85% full) ----------
  async function save() {
    if (!kvCmd) return;
    try {
      const info = await kvCmd(['INFO', 'memory']);
      const used = Number((/used_memory:(\d+)/.exec(info) || [])[1] || 0), max = Number((/maxmemory:(\d+)/.exec(info) || [])[1] || 0);
      if (max && used > (dirty || Object.keys(S.real?.pos || {}).length ? 0.97 : 0.85) * max) { st.kv = `not saved: store ${Math.round(used / max * 100)}% full (live bots first)`; return; }
      dirty = false;
      await kvCmd(['SET', KEY, JSON.stringify({...S, log: S.log.slice(0, 30), closed: S.closed.slice(0, 150), equity: S.equity.slice(-300)})]);
      st.kv = 'saved ' + ct();
    } catch (e) { st.kv = 'save failed: ' + e.message; }
  }
  async function load() {
    if (!kvCmd) return;
    try { const v = await kvCmd(['GET', KEY]); if (v) { const j = JSON.parse(v); if (j.strat === STRAT) { S = {...S, ...j}; for (const a of [...Object.keys(S.pos), ...Object.keys(S.real?.pos || {})]) coins[a] ||= {sym: (S.pos[a] || S.real.pos[a]).sym, pool: S.pos[a]?.pool, series: [], poolFee: 0.3}; say(`Loaded ${CH.name} paper account: $${r2(equity())}`); } } }
    catch (e) { say('Could not load saved ' + CH.name + ' paper account (' + e.message + '), starting fresh'); }
  }

  // ---------- loop ----------
  let busy = false;
  async function cycle() {
    if (busy) return; busy = true;
    try {
      if (now() - st.lastDiscover > 15 * 60e3 && now() - (st.discoverTry || 0) > 5 * 60e3) { st.discoverTry = now(); await discover(); }
      if (now() - (st.planAt || 0) > 10 * 60e3) { st.planAt = now(); await planSetup(); }
      await prices();
      for (const a of Object.keys(S.pos)) await manage(a);
      await planCheck();
      if (live.keyOk) await realSync();
      for (const a of Object.keys(coins)) if (!S.pos[a]) await check(a);
      if (live.keyOk && now() - (live.acct.t || 0) > 5 * 60e3) { await live.refresh(); realDay(); }
      if (dirty) await save();
      const last = S.equity[S.equity.length - 1];
      if (!last || now() - last.t > 15 * 60e3) { S.equity.push({t: now(), v: r2(equity())}); S.equity = S.equity.slice(-700); await save(); }
    } catch (e) { st.err = 'cycle: ' + e.message; say('cycle error: ' + e.message); }
    busy = false;
  }

  function view() {
    const open = Object.entries(S.pos).map(([a, p]) => { const v = valueNow(a, p), c = coins[a] || {}; return {sym: p.sym, addr: a, at: p.at, mc0: p.mc0, mcNow: c.mc, entry: p.entry, now: p.last, usdIn: r2(p.cost), value: r2(v), pnl: r2(v - p.cost), pct: r2((v / p.cost - 1) * 100), stopPct: r2((p.stop / p.entry - 1) * 100), peak: r2((p.hi / p.entry - 1) * 100)}; });
    const wins = S.closed.filter(x => x.pnl > 0), losses = S.closed.filter(x => x.pnl <= 0);
    const avg = xs => xs.length ? r2(xs.reduce((s, x) => s + x.pct, 0) / xs.length) : null;
    return {mode: 'PAPER', chain: CH.name, chainKey: chain, nativeSym: CH.nativeSym, strat: STRAT, plans: PLANS.map(P => ({...P, ...(S.plans?.[P.id] || {}), mcNow: coins[P.addr.toLowerCase()]?.mc ?? null})), updated: now(), startedAt: S.startedAt, startUsd: S.startUsd, cash: r2(S.cash), equity: r2(equity()),
      realized: r2(S.closed.reduce((s, x) => s + x.pnl, 0)), today: r2(dayKey() === S.day.key ? S.day.realized : 0), trades: S.closed.length, wins: wins.length, avgWinPct: avg(wins), avgLossPct: avg(losses),
      open, closed: S.closed.slice(0, 40), equityCurve: S.equity.slice(-200),
      watching: Object.values(sig).sort((a, b) => (b.mc || 0) - (a.mc || 0)),
      checks: Object.entries(coins).filter(([, c]) => c.safe).map(([a, c]) => ({sym: c.sym, ok: c.safe.ok, why: c.safe.why, buyTax: c.safe.buyTax, sellTax: c.safe.sellTax, holders: c.safe.holders, top10: c.safe.top10, lpLocked: c.safe.lpLocked, renounced: c.safe.renounced, at: c.safe.t})),
      log: S.log.slice(0, 40), feeds: {...st, ethUsd},
      real: (() => { const R = realBook(); return {on: live.on(), paused: live.paused(), keySet: live.keyOk, address: live.address, eth: live.acct.eth, usdc: live.acct.usdc, balancesAt: live.acct.t, err: live.acct.err, selfCheck: live.acct.selfCheck, equity: live.keyOk ? r2(realEquity()) : null, today: r2(R.day.key === dayKey() ? R.day.realized : 0),
        open: Object.entries(R.pos).map(([a, p]) => { const v = realValue(a, p); return {sym: p.sym, addr: a, at: p.at, mc0: p.mc0, mcNow: coins[a]?.mc, usdIn: r2(p.cost), value: r2(v), pnl: r2(v - p.cost), pct: r2((v / p.cost - 1) * 100), hash: p.hash}; }), closed: R.closed.slice(0, 40)}; })()};
  }

  if (autostart) load().then(() => { cycle(); setInterval(cycle, 30e3); });
  say(`${CH.name} bot starting (${STRAT}). Paper book always on; real money ${live.on() ? "ON" : "OFF"}.`);
  return {view, cycle, state: () => S};
}

export function basePage(chain = 'base') {
  const CH = CHAINS[chain];
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${CH.name} paper bot</title>
<style>body{font:15px/1.4 -apple-system,system-ui,sans-serif;margin:0;padding:12px;background:#0d1117;color:#e6edf3}h1{font-size:19px;margin:4px 0}h2{font-size:15px;margin:16px 0 6px;color:#8b949e}
.card{background:#161b22;border-radius:10px;padding:10px;margin:6px 0}.g{color:#3fb950}.r{color:#f85149}.m{color:#8b949e;font-size:13px}.big{font-size:24px;font-weight:600}</style></head><body>
<h1>${CH.name} memecoin bot</h1><div class="m">Top card = paper (shadow) account</div><div id="x">Loading…</div>
<script>
const e=x=>String(x??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const mc=v=>!v?'?':v>=1e9?'$'+(v/1e9).toFixed(2)+'B':v>=1e6?'$'+(v/1e6).toFixed(2)+'M':'$'+Math.round(v/1e3)+'K';
const pr=v=>v?'$'+Number(v).toPrecision(4):'?';const usd=v=>(v<0?'-':'')+'$'+Math.abs(v).toFixed(2);const cls=v=>v>=0?'g':'r';
const t=x=>new Date(x).toLocaleString('en-US',{timeZone:'America/Chicago',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})+' CT';
async function go(){try{const s=await (await fetch('/${chain}/state')).json();let h='';
h+='<div class="card"><div class="big">'+usd(s.equity)+'</div><div class="m">started '+usd(s.startUsd)+' · cash '+usd(s.cash)+' · today <span class="'+cls(s.today)+'">'+usd(s.today)+'</span> · all closed <span class="'+cls(s.realized)+'">'+usd(s.realized)+'</span></div>';
h+='<div class="m">'+s.trades+' trades, '+s.wins+' wins'+(s.avgWinPct!=null?' · avg win +'+s.avgWinPct+'%':'')+(s.avgLossPct!=null?' · avg loss '+s.avgLossPct+'%':'')+'</div></div>';
const R=s.real||{};h+='<h2>Real money</h2><div class="card">'+(!R.keySet?(s.chainKey!=='base'?'<span class="m">Paper only on this chain for now</span>':'<span class="m">Off: no bot wallet key yet (BASE_BOT_KEY)</span>'):'<div class="big">'+usd(R.equity||0)+'</div><div class="m">'+(R.on?(R.paused?'<b class="r">ON, new buys paused</b>':'<b class="g">ON</b>'):'<b>OFF</b> (BASE_LIVE not on)')+' · USDC '+usd(R.usdc||0)+' · '+(s.nativeSym||'ETH')+' for gas '+(R.eth??0).toFixed(5)+' · today <span class="'+cls(R.today||0)+'">'+usd(R.today||0)+'</span></div><div class="m">Wallet '+e(R.address)+'</div>')+'</div>';
if(R.open&&R.open.length)h+=R.open.map(p=>'<div class="card"><b>REAL '+e(p.sym)+'</b> <span class="'+cls(p.pnl)+'">'+usd(p.pnl)+' ('+p.pct+'%)</span><div class="m">Entry '+mc(p.mc0)+' → now '+mc(p.mcNow)+' · in '+usd(p.usdIn)+' · '+t(p.at)+'</div></div>').join('');
if(R.closed&&R.closed.length)h+=R.closed.slice(0,10).map(c=>'<div class="card"><b>REAL '+e(c.sym)+'</b> sold <span class="'+cls(c.pnl)+'">'+usd(c.pnl)+' ('+c.pct+'%)</span><div class="m">'+mc(c.mc0)+' → '+mc(c.mc1)+' · '+e(c.why)+' · '+t(c.out)+'</div></div>').join('');
h+='<h2>Paper (shadow) open trades</h2>'+(s.open.length?s.open.map(p=>'<div class="card"><b>'+e(p.sym)+'</b> <span class="'+cls(p.pnl)+'">'+usd(p.pnl)+' ('+p.pct+'%)</span><div class="m">Entry '+mc(p.mc0)+' ('+pr(p.entry)+') → now '+mc(p.mcNow)+' ('+pr(p.now)+') · in '+usd(p.usdIn)+' · stop '+p.stopPct+'% · best +'+p.peak+'% · '+t(p.at)+'</div></div>').join(''):'<div class="m">None</div>');
h+='<h2>Coins watched</h2>'+s.watching.slice(0,25).map(w=>'<div class="card"><b>'+e(w.sym)+'</b> '+mc(w.mc)+' <span class="m">('+pr(w.price)+')</span><div class="m">'+e(w.stage)+'</div></div>').join('');
h+='<h2>Recent sales</h2>'+(s.closed.length?s.closed.map(c=>'<div class="card"><b>'+e(c.sym)+'</b> <span class="'+cls(c.pnl)+'">'+usd(c.pnl)+' ('+c.pct+'%)</span><div class="m">'+mc(c.mc0)+' → '+mc(c.mc1)+' · '+e(c.why)+' · '+t(c.out)+'</div></div>').join(''):'<div class="m">None yet</div>');
h+='<h2>Log</h2><div class="card m">'+s.log.slice(0,15).map(e).join('<br>')+'</div><div class="m">Updated '+t(s.updated)+'</div>';
document.getElementById('x').innerHTML=h;}catch(e){document.getElementById('x').textContent='Could not load: '+e.message}}
go();setInterval(go,60000);</script></body></html>`;
}
