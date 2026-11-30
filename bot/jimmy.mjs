// JIMMY bot: trades ONE coin (by contract address, never by name) on Jupiter, by fixed rules.
//
// PAPER mode (default): fake money, real prices. No wallet, no key, nothing signed.
// LIVE mode needs ALL of these, or it stays on paper:
//   - env LIVE_TRADING = "on"   (a GitHub repo variable the owner sets by hand)
//   - env BOT_PRIVATE_KEY       (the key of a NEW wallet that only holds bot money, as a GitHub secret)
// It refuses to run live with the owner's main Phantom wallet.
//
// Rules it always follows:
//   - one position at a time, never buys more while holding (no averaging down)
//   - buys only after a dip AND a bounce, never into a spike
//   - take profit, stop loss, trailing stop, max hold time
//   - max slippage and max price impact on every swap
//   - daily loss limit (no more buys that day), total loss limit (no more buys at all)
import fs from 'node:fs';

const STATE_FILE = process.argv[2] || 'jimmy.json';
const CONFIG_FILE = process.env.CONFIG_FILE || new URL('./jimmy-config.json', import.meta.url);
const RUN_SECONDS = Number(process.env.RUN_SECONDS ?? 270); // 0 = run forever (always-on server)
const TICK_MS = Number(process.env.TICK_MS || 15000);
const JUP = process.env.JUP_API || 'https://lite-api.jup.ag';
const SOL = 'So11111111111111111111111111111111111111112';
const MAIN_WALLET = {start: '5k', end: 'fQ'}; // owner's main Phantom wallet (5k…fQ): never trade with it

const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
const MINT = cfg.contract;
if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(MINT || '')) throw new Error('Bad contract address in config');

const now = () => Date.now();
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const usd = (v, d = 2) => (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(d);
const sgn = v => (v >= 0 ? '+$' : '-$') + Math.abs(v).toFixed(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dayKey = t => new Date(t).toLocaleDateString('en-CA', {timeZone: cfg.timeZone || 'UTC'});

// ---------- state ----------
const fresh = () => ({mode: 'paper', coin: cfg.coinName, mint: MINT, cash: cfg.budget, pos: null, closed: [], hist: [], curve: [[now(), cfg.budget]],
  day: {key: dayKey(now()), pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: now(), runs: 0, tick: 0});
let S;
try { S = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { S = fresh(); }
const log = msg => { S.log.unshift([now(), msg]); S.log = S.log.slice(0, 300); console.log(new Date().toISOString().slice(11, 19), msg); };

// ---------- market data ----------
async function getJSON(url, opts = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, {...opts, signal: ctl.signal, headers: {accept: 'application/json', ...(opts.body ? {'content-type': 'application/json'} : {})}});
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
    return await r.json();
  } finally { clearTimeout(t); }
}
const market = process.env.MOCK_MARKET ? (await import(process.env.MOCK_MARKET)).default : {
  async prices() {
    const j = await getJSON(JUP + '/price/v3?ids=' + MINT + ',' + SOL);
    return {coin: num(j?.[MINT]?.usdPrice), sol: num(j?.[SOL]?.usdPrice)};
  },
  async info() {
    const r = await getJSON(JUP + '/tokens/v2/search?query=' + MINT);
    const t = (Array.isArray(r) ? r : []).find(x => (x.id || x.address) === MINT); // exact contract match only
    if (!t) return null;
    return {symbol: t.symbol, liq: num(t.liquidity), mcap: num(t.mcap ?? t.fdv), holders: num(t.holderCount), decimals: num(t.decimals),
      mintOff: t.audit?.mintAuthorityDisabled, freezeOff: t.audit?.freezeAuthorityDisabled};
  }
};

// ---------- paper trading ----------
const noise = () => 0.001 + Math.random() * 0.004; // 0.1% to 0.5% extra
const impact = (amt, liq) => amt / (Math.max(liq || 0, 1000) / 2 + amt);
const NET_FEE = 0.02; // Solana network + priority fee per swap, in $ (Jupiter's API itself charges no fee)
const paper = {
  async buy(spendUsd, price, info) {
    const worse = impact(spendUsd, info.liq) + noise();
    if (worse * 100 > cfg.maxSlippagePct) throw new Error('Swap would cost ' + (worse * 100).toFixed(2) + '% in slippage, over your ' + cfg.maxSlippagePct + '% limit');
    const fill = price * (1 + worse);
    S.cash -= spendUsd + NET_FEE; S.fees += NET_FEE; S.slip += spendUsd * worse / (1 + worse);
    return {cost: spendUsd + NET_FEE, qty: spendUsd / fill, entry: fill};
  },
  async sell(pos, price, info, urgent) {
    const gross = pos.qty * price, worse = Math.min(0.9, impact(gross, info?.liq) + noise());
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
  if (process.env.LIVE_TRADING !== 'on') return null;
  if (!process.env.BOT_PRIVATE_KEY) { log('LIVE_TRADING is on but no BOT_PRIVATE_KEY secret is set. Staying on paper.'); return null; }
  const {Connection, Keypair, PublicKey, VersionedTransaction} = await import('@solana/web3.js');
  const bs58 = (await import('bs58')).default;
  const raw = process.env.BOT_PRIVATE_KEY.trim();
  const kp = Keypair.fromSecretKey(raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw));
  const addr = kp.publicKey.toBase58();
  if (addr.startsWith(MAIN_WALLET.start) && addr.endsWith(MAIN_WALLET.end)) throw new Error('This key looks like your MAIN Phantom wallet. The bot will not use it. Make a new wallet for the bot.');
  const conn = new Connection(process.env.RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
  const mintPk = new PublicKey(MINT);
  const solBal = async () => (await conn.getBalance(kp.publicKey)) / 1e9;
  const tokBal = async () => {
    const r = await conn.getParsedTokenAccountsByOwner(kp.publicKey, {mint: mintPk});
    let raw = 0n, dec = 6;
    for (const a of r.value) { const u = a.account.data.parsed.info.tokenAmount; raw += BigInt(u.amount); dec = u.decimals; }
    return {raw, dec, ui: Number(raw) / 10 ** dec};
  };
  async function swap(inputMint, outputMint, amountRaw, check) {
    const q = await getJSON(`${JUP}/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${Math.round(cfg.maxSlippagePct * 100)}&restrictIntermediateTokens=true`);
    check(q); // throws if the price is too far off what we expect
    const s = await getJSON(JUP + '/swap/v1/swap', {method: 'POST', body: JSON.stringify({quoteResponse: q, userPublicKey: addr, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: {priorityLevelWithMaxLamports: {maxLamports: 300000, priorityLevel: 'high'}}})});
    const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, 'base64'));
    tx.sign([kp]);
    const sig = await conn.sendRawTransaction(tx.serialize(), {maxRetries: 3});
    log('Sent swap ' + sig);
    const c = await conn.confirmTransaction({signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: s.lastValidBlockHeight}, 'confirmed');
    if (c.value.err) throw new Error('Swap failed on chain (no money moved except the network fee): ' + JSON.stringify(c.value.err));
    return sig;
  }
  return {
    addr,
    async buy(spendUsd, price, info, solPrice) {
      const sol0 = await solBal(), tok0 = await tokBal();
      const lamports = Math.floor(spendUsd / solPrice * 1e9);
      if (sol0 - lamports / 1e9 < cfg.solReserve) throw new Error('Not enough SOL in the bot wallet (has ' + sol0.toFixed(4) + ' SOL)');
      const dec = info.decimals ?? tok0.dec;
      const sig = await swap(SOL, MINT, lamports, q => {
        const got = Number(q.outAmount) / 10 ** dec, implied = spendUsd / got;
        const worse = implied / price - 1;
        if (worse * 100 > cfg.maxPriceImpactPct) throw new Error('Quote is ' + (worse * 100).toFixed(2) + '% worse than the market price, over your ' + cfg.maxPriceImpactPct + '% limit. Skipped.');
      });
      const sol1 = await solBal(), tok1 = await tokBal();
      const qty = tok1.ui - tok0.ui, cost = (sol0 - sol1) * solPrice;
      if (qty <= 0) throw new Error('Swap confirmed but no JIMMY arrived. Check ' + sig);
      return {cost, qty, entry: cost / qty, sig};
    },
    async sell(pos, price, info, urgent, solPrice) {
      const sol0 = await solBal(), tok = await tokBal();
      if (tok.raw === 0n) return {out: 0, note: 'no JIMMY left in the wallet'};
      const sig = await swap(MINT, SOL, tok.raw.toString(), q => {
        const gotUsd = Number(q.outAmount) / 1e9 * solPrice, worse = 1 - gotUsd / (tok.ui * price);
        if (!urgent && worse * 100 > cfg.maxPriceImpactPct) throw new Error('Sell quote is ' + (worse * 100).toFixed(2) + '% under market, waiting for a better one');
      });
      const sol1 = await solBal();
      return {out: (sol1 - sol0) * solPrice, sig};
    },
    async balanceUsd(solPrice) { return Math.max(0, (await solBal()) - cfg.solReserve) * solPrice; },
    tokBal
  };
}

// ---------- the rules ----------
function canBuy(price, info) {
  if (S.pos) return 'Already holding (never adds to a position)';
  if (!info) return 'Couldn\'t confirm the contract on Jupiter';
  if (info.mintOff !== true || info.freezeOff !== true) return 'Mint or freeze authority is on (unsafe)';
  if ((info.liq ?? 0) < cfg.minLiquidity) return 'Liquidity under ' + usd(cfg.minLiquidity, 0);
  if (S.totalPnl <= -cfg.totalLossLimit) return 'Total loss limit hit (' + usd(cfg.totalLossLimit, 0) + '). Bot stopped buying';
  if (S.day.pnl <= -cfg.dailyLossLimit) return 'Daily loss limit hit. No more buys today';
  if (S.day.buys >= cfg.maxBuysPerDay) return 'Max buys for today reached';
  if (now() - S.lastLossAt < cfg.cooldownAfterLossMin * 60e3) return 'Cooling off after a loss';
  if (cfg.maxBuyPrice && price > cfg.maxBuyPrice) return 'Price above your max buy price';
  const win = S.hist.filter(([t]) => t >= now() - cfg.dipWindowMin * 60e3);
  if (!win.length || win[0][0] > now() - cfg.dipWindowMin * 0.5 * 60e3) return 'Still collecting price history';
  let hi = win[0]; for (const h of win) if (h[1] >= hi[1]) hi = h;
  const lo = Math.min(...win.filter(([t]) => t >= hi[0]).map(h => h[1]), price);
  const recent = S.hist.filter(([t]) => t >= now() - cfg.noChaseWindowMin * 60e3).map(h => h[1]);
  if (recent.length && (price / Math.min(...recent) - 1) * 100 > cfg.noChaseUpPct) return 'Pumping fast, won\'t chase';
  if ((1 - price / hi[1]) * 100 < cfg.dipPct) return 'Waiting for a ' + cfg.dipPct + '% dip';
  if ((price / lo - 1) * 100 < cfg.bouncePct) return 'Dipped, waiting for a bounce';
  return null;
}
function exitReason(p, price, prev, info) {
  const ch = (price / p.entry - 1) * 100;
  p.peak = Math.max(p.peak, price);
  if (prev && price / prev - 1 <= -0.4) return ['Crashed ' + Math.round((1 - price / prev) * 100) + '% in 15 seconds (rug?)', true];
  if (info && info.freezeOff === false) return ['Freeze authority turned on (danger)', true];
  if (ch >= cfg.takeProfitPct) return ['Take profit'];
  if (ch <= -cfg.stopLossPct) return ['Stop loss', true];
  if ((p.peak / p.entry - 1) * 100 >= cfg.trailStartPct && (1 - price / p.peak) * 100 >= cfg.trailPct) return ['Trailing stop'];
  if ((now() - p.at) / 3.6e6 >= cfg.maxHoldHours) return ['Held too long'];
  return null;
}

// ---------- main loop ----------
let info = S.info || null, infoAt = 0;
async function step() {
  if (dayKey(now()) !== S.day.key) S.day = {key: dayKey(now()), pnl: 0, buys: 0};
  if (now() - infoAt > 5 * 60e3) { try { info = await market.info(); infoAt = now(); S.info = info; } catch (e) { log('Couldn\'t refresh coin info: ' + e.message); } }
  const px = await market.prices();
  if (!px.coin || !px.sol) throw new Error('No price from Jupiter');
  const prev = S.hist.length ? S.hist[S.hist.length - 1][1] : null;
  S.hist.push([now(), px.coin]);
  S.hist = S.hist.filter(([t]) => t >= now() - 3 * 3.6e6);
  S.price = px.coin; S.solPrice = px.sol;
  const T = live || paper;

  if (S.pos) {
    const p = S.pos; p.last = px.coin; p.value = p.qty * px.coin;
    const ex = exitReason(p, px.coin, prev, info);
    if (ex) {
      try {
        const r = await T.sell(p, px.coin, info, !!ex[1], px.sol);
        const pnl = r.out - p.cost;
        S.closed.unshift({cost: p.cost, out: r.out, pnl, why: ex[0], at: now(), held: now() - p.at, entry: p.entry, exit: px.coin, sig: r.sig});
        S.closed = S.closed.slice(0, 500);
        S.day.pnl += pnl; S.totalPnl += pnl; if (pnl < 0) S.lastLossAt = now();
        S.pos = null;
        log('SOLD ' + cfg.coinName + ' (' + ex[0] + '): ' + sgn(pnl));
      } catch (e) { log('Sell failed, will retry: ' + e.message); }
    }
    S.waiting = S.pos ? 'Holding' : 'Just sold';
    return;
  }
  const why = canBuy(px.coin, info);
  S.waiting = why || 'Buying';
  if (why) return;
  const bal = await T.balanceUsd(px.sol);
  const room = cfg.budget + Math.min(0, S.totalPnl); // never put more than the budget (minus losses) to work
  const spend = Math.min(cfg.buySize, bal, room);
  if (spend < 5) { S.waiting = 'Not enough money left for a buy'; return; }
  try {
    const r = await T.buy(spend, px.coin, info, px.sol);
    S.pos = {cost: r.cost, qty: r.qty, entry: r.entry, peak: r.entry, last: px.coin, at: now(), sig: r.sig};
    S.day.buys++;
    log('BOUGHT ' + cfg.coinName + ' for ' + usd(r.cost) + ' at ' + r.entry.toPrecision(4));
  } catch (e) { log('Buy skipped: ' + e.message); }
}

async function equity() {
  if (!live) return S.cash + (S.pos ? S.pos.qty * (S.price || S.pos.entry) : 0);
  return (await live.balanceUsd(S.solPrice)) + cfg.solReserve * S.solPrice + (S.pos ? S.pos.qty * S.price : 0);
}
const save = () => { S.updated = now(); S.cfg = cfg; fs.writeFileSync(STATE_FILE, JSON.stringify(S)); };

live = await setupLive().catch(e => { log('LIVE setup refused: ' + e.message); S.lastError = e.message; return null; });
if (live && S.mode !== 'live') { // first live run: start a clean record so paper results don't mix in
  const keepLog = S.log; S = fresh(); S.log = keepLog; S.mode = 'live';
  log('LIVE trading switched on with bot wallet ' + live.addr);
}
if (!live && S.mode === 'live') { log('Live trading is off now. Not trading (paper results were reset when live started).'); }
S.wallet = live?.addr || null;
S.blocked = null;
if (live && !S.pos) {
  try {
    const t = await live.tokBal();
    if (t.ui > 0) { S.blocked = 'The bot wallet holds JIMMY it didn\'t buy. It won\'t trade until that\'s sold.'; log(S.blocked); }
  } catch (e) { S.blocked = 'Couldn\'t read the bot wallet (' + e.message + '). Not trading this run.'; log(S.blocked); }
}

S.runs = (S.runs || 0) + 1;
const end = RUN_SECONDS > 0 ? now() + RUN_SECONDS * 1000 : Infinity;
while (now() < end) {
  const t0 = now();
  try {
    if (S.mode === 'live' && !live) S.waiting = 'Live is switched off';
    else if (S.blocked) S.waiting = S.blocked;
    else await step();
    S.lastError = null;
  } catch (e) { S.lastError = e.message; log('Check failed: ' + e.message); }
  S.tick++;
  try { const q = await equity(); if (Number.isFinite(q)) S.equity = q; } catch (e) {}
  if (Number.isFinite(S.equity)) { S.curve.push([now(), +S.equity.toFixed(4)]); if (S.curve.length > 4000) S.curve = S.curve.filter((_, i) => i % 2 === 0); }
  save();
  const wait = TICK_MS - (now() - t0);
  if (now() + wait >= end) break;
  await sleep(Math.max(0, wait));
}
save();
console.log('Mode', S.mode, 'equity', S.equity?.toFixed(2), 'total P&L', S.totalPnl.toFixed(2), 'trades', S.closed.length, 'now:', S.waiting);
