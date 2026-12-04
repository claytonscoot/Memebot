// Test-only fake chain for bot/steady.mjs (MOCK_LIVE, only together with MOCK_MARKET). No key, no network, nothing signed.
// The chain lives in a JSON file (MOCK_CHAIN) so a second engine process (a restart) sees the same wallet and transactions.
//   {tok: coins held, sol: SOL held, txs: {sig: {state: 'landed'|'failed'|'expired'|'unknown', amounts: {sol, tok}}},
//    sends: [every buy/sell the engine asked for], buyMode: 'ok'|'pending', sellMode: 'ok'|'pending'}
import fs from 'node:fs';
import {ltpClient} from '../ltp.mjs';
const F = process.env.MOCK_CHAIN;
const load = () => JSON.parse(fs.readFileSync(F, 'utf8')), store = c => fs.writeFileSync(F, JSON.stringify(c));
export default function create({getS, cfg, now}) {
  let n = 0; const sig = k => 'MockSig' + k + (Date.now()) + '_' + (n++);
  const bal = () => { const c = load(); return {ui: c.tok, raw: BigInt(Math.round(c.tok * 1e6)), decimals: 6}; };
  // Fake Jupiter Trigger V2 (Job 1c tests), on when the chain has an "ltp" object: {orders: {}, cancelFail: n, placeFail: '...'}.
  // The real ltp.mjs client talks to it, so auth, deposit, create, history and cancel all run through the same code as live.
  const jr = (code, j) => ({ok: code < 300, status: code, text: async () => JSON.stringify(j)});
  const fakeFetch = async (url, {method = 'GET', body} = {}) => {
    const c = load(), L = c.ltp, u = new URL(url), path = u.pathname.replace('/trigger/v2', ''), b = body ? JSON.parse(body) : {};
    const px = getS().pos?.last ?? 0;
    for (const o of Object.values(L.orders)) if (o.state === 'open' && px >= o.trigger && !L.noFill) { o.state = 'filled'; o.used = o.raw; o.out = Math.round(o.raw / 1e6 * px / 150 * 1e9); c.sol += o.out / 1e9; }
    const done = j => { store(c); return jr(200, j); };
    if (path === '/auth/challenge') return done({challenge: 'sign me'});
    if (path === '/auth/verify') return done({accessToken: 'A', refreshToken: 'R', expiresAt: now() + 15 * 60e3});
    if (path === '/vault') return done({vault: 'V'});
    if (path === '/deposit/craft') return done({transaction: 'dGVzdA==', requestId: 'req' + n++, amount: b.amount});
    if (path === '/orders/price') { if (L.placeFail) { store(c); return jr(400, {error: L.placeFail}); } const id = 'O' + n++; L.orders[id] = {id, raw: +b.inputAmount, used: 0, out: 0, state: 'open', trigger: b.triggerPriceUsd}; c.tok -= +b.inputAmount / 1e6; c.sends.push({kind: 'ltp_place', at: now(), raw: +b.inputAmount, trigger: b.triggerPriceUsd}); return done({id, txSignature: 'DepSig'}); }
    if (path === '/orders/history') { const act = u.searchParams.get('state') === 'active'; return done({orders: Object.values(L.orders).filter(o => (o.state === 'open') === act).map(o => ({id: o.id, orderState: o.state, initialInputAmount: String(o.raw), remainingInputAmount: String(o.raw - o.used), inputUsed: String(o.used), outputAmount: String(o.out)}))}); }
    let m = path.match(/^\/orders\/price\/cancel\/(.+)$/);
    if (m) { if (L.cancelFail > 0) { L.cancelFail--; store(c); return jr(400, {error: 'cancel refused (test)'}); } return done({transaction: 'dGVzdA==', requestId: 'c' + n++}); }
    m = path.match(/^\/orders\/price\/confirm-cancel\/(.+)$/);
    if (m) { const o = L.orders[m[1]]; if (o.state === 'open') { o.state = 'cancelled'; c.tok += (o.raw - o.used) / 1e6; } c.sends.push({kind: 'ltp_cancel', at: now()}); return done({id: o.id, txSignature: 'CanSig'}); }
    return jr(404, {error: 'no route ' + path});
  };
  const ltp = (() => { try { return load().ltp ? ltpClient({apiKey: 'test', wallet: 'MockWallet1111111111111111111111111111111111', fetch: fakeFetch, sleep: async () => {}, now: Date.now, signMessage: async () => new Uint8Array(64).fill(1), signTx: async b => b}) : null; } catch (e) { return null; } })();
  return {
    addr: 'MockWallet1111111111111111111111111111111111',
    ltp,
    async resolveTx(pt) { const t = load().txs[pt.sig]; return t ? {state: t.state, amounts: t.amounts, why: t.why || 'mock'} : {state: 'unknown', why: 'not found on the fake chain'}; },
    setSwapLabel() {},
    async buy(spendUsd, price, info, solPrice, limit) {
      const c = load(); const s = sig('B'), qty = spendUsd / price;
      c.sends.push({kind: 'buy', at: now(), usd: spendUsd, price, sig: s});
      if (c.buyMode === 'pending') { c.txs[s] = {state: 'unknown'}; store(c); getS().pendingTx = {sig: s, kind: 'buy', why: 'test', sentAt: now()}; const e = new Error('Buy sent, outcome unknown (test)'); e.pending = true; throw e; }
      c.tok += qty; c.sol -= spendUsd / solPrice; store(c);
      return {cost: spendUsd, qty, entry: price, sig: s};
    },
    async sell(pos, price, info, urgent, solPrice, frac = 1) {
      const c = load(); const qty = pos.qty * frac, s = sig('S');
      if (c.tok <= 0) { const e = new Error('Wallet shows no ' + cfg.coinName + ' (test)'); e.missing = true; throw e; }
      c.sends.push({kind: 'sell', at: now(), qty, price, frac, sig: s});
      if (c.sellMode === 'pending') { c.txs[s] = {state: 'unknown'}; store(c); getS().pendingTx = {sig: s, kind: 'sell', why: 'test', sentAt: now()}; const e = new Error('Sell sent, outcome unknown (test)'); e.pending = true; throw e; }
      c.tok -= qty; c.sol += qty * price / solPrice; store(c);
      return {out: qty * price, sig: s, soldQty: qty};
    },
    async balanceUsd() { const c = load(); return c.sol * 150; },
    async tokBal() { return bal(); }, async jupBal() { return bal(); }, async tokFromFeed() { return null; },
    async walletTotal(solPrice) { const c = load(); return c.sol * (solPrice || 150); },
    async sellCheck() { return {ok: true}; }, async dryRun() { return {ok: true, stage: 'mock'}; },
  };
}
