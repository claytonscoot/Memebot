// REAL-MONEY Base trading for the Base bot. OFF unless BOTH are set in Render env:
//   BASE_BOT_KEY = the bot wallet's private key (a fresh wallet used only by the bot)
//   BASE_LIVE    = on
// BASE_PAUSE=on stops new buys (sells and stops keep running). Without BASE_LIVE=on this file never sends anything.
//
// Money: USDC on Base (native USDC). Gas: a little ETH on Base (the bot keeps at least BASE_GAS_MIN_ETH, default 0.0005).
// Swaps: KyberSwap aggregator (free, no key) USDC <-> coin. Approvals are for the exact amount of each swap, never unlimited.
// Limits (same as Solana): buy = 20% of the real account (USDC + open trades), min $2; no adds; no averaging down;
//   -$10 realized in a CT day stops new real buys; 60% one-day account drop stops new real buys;
//   buy refused if the route loses more than 3% (price impact + fees), slippage 1.5% on buys, 3% on sells (10% on rug/crash exits);
//   failed sells retry each cycle, at most 12 tries per coin per day (gas costs about $0.01 a try).
import {addressOf, send, ethBalance, erc20Balance, erc20Allowance, erc20Decimals, approveData} from './evm.mjs';

export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const KY = 'https://aggregator-api.kyberswap.com/base/api/v1';
const KY_HEAD = {'x-client-id': 'paper-bot', 'content-type': 'application/json'};
const GAS_MIN = BigInt(Math.round(Number(process.env.BASE_GAS_MIN_ETH || 0.0005) * 1e18));
const MAX_ROUTE_LOSS = 3;

export function makeBaseLive({say}) {
  const key = (process.env.BASE_BOT_KEY || '').trim().replace(/^(?!0x)/, '0x');
  const keyOk = /^0x[0-9a-fA-F]{64}$/.test(key);
  const address = keyOk ? addressOf(key) : null;
  const acct = {address, eth: null, usdc: null, t: 0, err: ''};
  const on = () => process.env.BASE_LIVE === 'on' && keyOk;
  const paused = () => process.env.BASE_PAUSE === 'on';

  async function refresh() {
    if (!address) return acct;
    try { const [e, u] = await Promise.all([ethBalance(address), erc20Balance(USDC, address)]); Object.assign(acct, {eth: Number(e) / 1e18, usdc: Number(u) / 1e6, ethWei: e, usdcRaw: u, t: Date.now(), err: ''}); }
    catch (e) { acct.err = e.message; }
    return acct;
  }

  async function route(tokenIn, tokenOut, amountIn) {
    const u = `${KY}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`;
    const r = await (await fetch(u, {headers: KY_HEAD, signal: AbortSignal.timeout(15000)})).json();
    if (r.code !== 0 || !r.data?.routeSummary) throw new Error('no route: ' + (r.message || r.code));
    return r.data;
  }
  async function build(rt, slipBps) {
    const r = await (await fetch(`${KY}/route/build`, {method: 'POST', headers: KY_HEAD, body: JSON.stringify({routeSummary: rt.routeSummary, sender: address, recipient: address, slippageTolerance: slipBps, deadline: Math.floor(Date.now() / 1000) + 300}), signal: AbortSignal.timeout(15000)})).json();
    if (r.code !== 0 || !r.data?.data) throw new Error('build failed: ' + (r.message || r.code));
    return r.data;
  }
  async function ensureAllowance(token, spender, amount) {
    if (await erc20Allowance(token, address, spender) >= amount) return 0n;
    const {feeWei} = await send(key, {to: token, data: approveData(spender, amount)});
    return feeWei;
  }

  // Buy `usd` worth of `token`. Returns {qty (raw), decimals, usdIn, feeUsd, hash, routeLossPct}.
  async function buy(token, usd, ethUsd) {
    if (!on()) throw new Error('live off');
    if (paused()) throw new Error('BASE_PAUSE is on');
    await refresh();
    if (acct.ethWei < GAS_MIN) throw new Error(`not enough ETH for gas (${acct.eth?.toFixed(5)} ETH)`);
    const amountIn = BigInt(Math.floor(Math.min(usd, acct.usdc) * 1e6));
    if (amountIn < 2_000_000n) throw new Error('under $2 of USDC');
    const rt = await route(USDC, token, amountIn);
    const inUsd = +rt.routeSummary.amountInUsd || Number(amountIn) / 1e6, outUsd = +rt.routeSummary.amountOutUsd || 0;
    const loss = outUsd > 0 ? (1 - outUsd / inUsd) * 100 : 99;
    if (loss > MAX_ROUTE_LOSS) throw new Error(`route loses ${loss.toFixed(2)}% (max ${MAX_ROUTE_LOSS}%)`);
    const before = await erc20Balance(token, address);
    let fee = await ensureAllowance(USDC, rt.routerAddress, amountIn);
    const b = await build(rt, 150);
    const tx = await send(key, {to: b.routerAddress, data: b.data, value: BigInt(b.transactionValue || 0)});
    fee += tx.feeWei;
    const after = await erc20Balance(token, address), decimals = await erc20Decimals(token);
    await refresh();
    return {qty: (after - before).toString(), decimals, usdIn: Number(amountIn) / 1e6, feeUsd: Number(fee) / 1e18 * (ethUsd || 0), hash: tx.hash, routeLossPct: +loss.toFixed(2)};
  }

  // Sell the bot's whole balance of `token`. Returns {usdOut, feeUsd, hash}.
  async function sell(token, slipBps, ethUsd, frac = 1) {
    if (!keyOk) throw new Error('no key');
    await refresh();
    if (acct.ethWei < GAS_MIN / 4n) throw new Error('not enough ETH for gas');
    const bal = await erc20Balance(token, address);
    if (bal === 0n) return {usdOut: 0, feeUsd: 0, hash: null, empty: true};
    const amt = frac >= 0.999 ? bal : bal * BigInt(Math.round(frac * 1e6)) / 1000000n;
    const rt = await route(token, USDC, amt);
    const u0 = acct.usdcRaw;
    let fee = await ensureAllowance(token, rt.routerAddress, amt);
    const b = await build(rt, slipBps);
    const tx = await send(key, {to: b.routerAddress, data: b.data, value: 0n});
    fee += tx.feeWei;
    await refresh();
    return {usdOut: Number(acct.usdcRaw - u0) / 1e6, feeUsd: Number(fee) / 1e18 * (ethUsd || 0), hash: tx.hash};
  }

  // Start-up self-check (no trade): read balances and ask KyberSwap for a $5 USDC -> WETH quote.
  async function selfCheck() {
    const out = [];
    await refresh(); out.push(acct.err ? 'balances FAILED: ' + acct.err : `balances OK (${acct.usdc} USDC, ${acct.eth?.toFixed(5)} ETH)`);
    try { const r = await route(USDC, '0x4200000000000000000000000000000000000006', 5000000n); out.push(`KyberSwap quote OK ($5 USDC -> $${(+r.routeSummary.amountOutUsd).toFixed(2)} of ETH)`); } catch (e) { out.push('KyberSwap quote FAILED: ' + e.message); }
    acct.selfCheck = out.join('; '); say('Base real-money self-check: ' + acct.selfCheck);
  }
  if (keyOk) selfCheck().catch(() => {});
  if (keyOk) say(`Base REAL wallet ${address}: trading ${on() ? 'ON' : 'OFF (BASE_LIVE not on)'}${paused() ? ', new buys PAUSED' : ''}`);
  else if (process.env.BASE_BOT_KEY) say('BASE_BOT_KEY is set but is not a 64-character hex private key; real trading stays off');
  return {on, paused, keyOk, address, acct, refresh, buy, sell};
}
