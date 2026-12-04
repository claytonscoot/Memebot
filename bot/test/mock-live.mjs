// Test-only fake chain for bot/steady.mjs (MOCK_LIVE, only together with MOCK_MARKET). No key, no network, nothing signed.
// The chain lives in a JSON file (MOCK_CHAIN) so a second engine process (a restart) sees the same wallet and transactions.
//   {tok: coins held, sol: SOL held, txs: {sig: {state: 'landed'|'failed'|'expired'|'unknown', amounts: {sol, tok}}},
//    sends: [every buy/sell the engine asked for], buyMode: 'ok'|'pending', sellMode: 'ok'|'pending'}
import fs from 'node:fs';
const F = process.env.MOCK_CHAIN;
const load = () => JSON.parse(fs.readFileSync(F, 'utf8')), store = c => fs.writeFileSync(F, JSON.stringify(c));
export default function create({getS, cfg, now}) {
  let n = 0; const sig = k => 'MockSig' + k + (Date.now()) + '_' + (n++);
  const bal = () => { const c = load(); return {ui: c.tok, raw: BigInt(Math.round(c.tok * 1e6)), decimals: 6}; };
  return {
    addr: 'MockWallet1111111111111111111111111111111111',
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
