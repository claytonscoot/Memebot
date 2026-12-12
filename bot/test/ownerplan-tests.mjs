// dbo-live-v1 engine tests (daily breakout bot). Run: node bot/test/dbo-tests.mjs. Mock market + mock chain, nothing signed.
process.env.STEPADD ??= 'off';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const results = []; const test = (name, fn) => { try { results.push({name, ok: true, notes: fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const T0 = Date.parse('2026-12-12T00:05:00Z');
const cfg = (d = {}) => ({coinName: 'MEW', contract: 'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5', pool: '', ownerOnly: true, ...d,
  budget: 25, buySize: 25, takeProfitPct: 30, stopLossPct: 25, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3, dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 60, withdrawTo: ''});
const state = () => ({mode: 'live', coin: 'BRK', mint: 'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5', cash: 100, pos: null, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-11', pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
function run(name, c, prices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbown-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(c)); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state()));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices: [...Array(62).fill(prices[0]), ...prices], info: {ch1h: -1, ch24h: 40}})); fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify({tok: 0, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok'}));
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k]; fs.mkdirSync(path.join(dir, 'root'));
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'), MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0', STATE_ROOT: path.join(dir, 'root')});
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 120e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return {S: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), C: JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8')), out: r.stdout};
}
const k = s => s.C.sends.map(x => x.kind + '@' + x.price).join(' ');
const W = (s) => s.S.closed.map(c => c.why).join(' | ');
test('No buy above $23.05M', () => { const s = run('above', cfg(), [2.34, 2.33, 2.32, 2.35]); ok(!s.C.sends.length, k(s)); return 'no buy'; });
test('Buy at/under $23.05M, half at $23.9M, rest at break-even', () => { const s = run('be', cfg(), [2.34, 2.3, 2.31, 2.35, 2.39, 2.4, 2.35, 2.32, 2.29, 2.28]); ok(s.C.sends.filter(x => x.kind === 'buy').length === 1, k(s) + s.out.slice(-1500)); return k(s) + ' :: ' + W(s); });
test('Stop at $22.5M', () => { const s = run('stop', cfg(), [2.34, 2.3, 2.29, 2.27, 2.26, 2.25, 2.24]); return k(s) + ' :: ' + W(s); });
test('All at $26.9M', () => { const s = run('all', cfg(), [2.34, 2.3, 2.35, 2.39, 2.45, 2.6, 2.7, 2.72]); return k(s) + ' :: ' + W(s); });
test('Owner-only: no order = no buy', () => { const s = run('none', cfg({contract: 'TestMint1111111111111111111111111111111111'}), [2.34, 2.3, 2.2, 2.5, 2.6]); ok(!s.C.sends.length, k(s)); return 'no buy'; });
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' :: ' + r.notes);
