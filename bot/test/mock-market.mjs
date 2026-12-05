// Test-only market for bot/steady.mjs (MOCK_MARKET). No wallet, no network, nothing signed.
// Reads a scripted list of prices from MOCK_SCRIPT and moves a fake clock 15 s per price, so a whole trade plays out
// in under a second. A pointer file lets a second process carry on where the first stopped (restart test).
import fs from 'node:fs';
const F = process.env.MOCK_SCRIPT, sc = JSON.parse(fs.readFileSync(F, 'utf8'));
const ptrF = F + '.ptr';
let i = 0; try { i = Number(fs.readFileSync(ptrF, 'utf8')) || 0; } catch (e) {}
const stopAt = Number(process.env.MOCK_STOP_AT ?? sc.prices.length); // restart test: the first process stops here
const T0 = sc.startAt;
let clock = T0 + i * 15e3;
Date.now = () => clock;
const info = {symbol: 'TST', liq: 500000, mcap: 1e7, supply: 1e7, holders: 20000, decimals: 6, mintOff: true, freezeOff: true, top10: 15, devPct: 0, sus: false, organic: 'high',
  buy5m: 6000, sell5m: 4000, buy1h: 70000, sell1h: 40000, ch1h: 2, ch24h: 4, created: T0 - 30 * 864e5, ...(sc.info || {})};
export default {
  async prices() {
    if (i >= stopAt) { clock += 365 * 864e5; return {coin: null, sol: 150, at: clock}; } // script done: jump past the run's end
    const p = sc.prices[i++]; clock = T0 + i * 15e3; fs.writeFileSync(ptrF, String(i));
    return {coin: p, sol: 150, at: clock};
  },
  async info() { return {...info, mcap: info.supply * (sc.prices[Math.max(0, i - 1)] || 1), ...(process.env.MOCK_FREEZE === '1' && i > 2 ? {freezeOff: false} : {}), ...(sc.liqs ? {liq: sc.liqs[Math.min(sc.liqs.length - 1, Math.max(0, i - 1))]} : {})}; }
};
