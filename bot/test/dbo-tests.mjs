// dbo-live-v1 engine tests (daily breakout bot). Run: node bot/test/dbo-tests.mjs. Mock market + mock chain, nothing signed.
process.env.STEPADD ??= 'off';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const results = []; const test = (name, fn) => { try { results.push({name, ok: true, notes: fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const T0 = Date.parse('2026-12-12T00:05:00Z');
const cfg = (d = {}) => ({coinName: 'BRK', contract: 'TestMint1111111111111111111111111111111111', pool: '', kind: 'dbo', dbo: {closeAt: T0 - 5 * 60e3, validUntil: T0 + 12 * 3.6e6, close: 1, maxEntry: 1.1, stopPx: 0.8, tpAll: 0.30, beAt: 0.15, be: 0.015, ...d},
  budget: 25, buySize: 25, takeProfitPct: 30, stopLossPct: 25, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3, dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''});
const state = () => ({mode: 'live', coin: 'BRK', mint: 'TestMint1111111111111111111111111111111111', cash: 100, pos: null, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-11', pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
function run(name, c, prices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbdbo-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(c)); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state()));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices: [...Array(62).fill(prices[0]), ...prices], info: {ch1h: -1, ch24h: 40}})); fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify({tok: 0, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok'}));
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k]; fs.mkdirSync(path.join(dir, 'root'));
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'), MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0', STATE_ROOT: path.join(dir, 'root')});
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 120e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return {S: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), C: JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8')), out: r.stdout};
}
const k = s => s.C.sends.map(x => x.kind + '@' + x.price).join(' ');
test('Buys the breakout once, sells ALL at +30%', () => { const s = run('tp', cfg(), [1.02, 1.02, 1.03, 1.05, 1.1, 1.2, 1.25, 1.3, 1.34, 1.36, 1.4]);
  const b = s.C.sends.filter(x => x.kind === 'buy'), sl = s.C.sends.filter(x => x.kind === 'sell'); ok(b.length === 1, 'buys: ' + k(s) + '\n' + s.out.slice(-1500)); ok(sl.length === 1 && /Breakout target/.test(s.S.closed[0]?.why), 'sells: ' + k(s) + ' ' + s.S.closed[0]?.why); return k(s); });
test('Over max entry (close +10%): no buy', () => { const s = run('max', cfg(), [1.15, 1.16, 1.15, 1.2]); ok(!s.C.sends.length, k(s)); return 'no buy'; });
test('Hard stop at stopPx', () => { const s = run('stop', cfg(), [1.02, 1.02, 1.0, 0.95, 0.9, 0.85, 0.79, 0.78]); const sl = s.C.sends.filter(x => x.kind === 'sell'); ok(sl.length === 1 && sl[0].price <= 0.8 && /Breakout stop/.test(s.S.closed[0]?.why), k(s) + ' ' + s.S.closed[0]?.why); return k(s); });
test('After +15%, break-even floor +1.5%', () => { const s = run('be', cfg(), [1.02, 1.02, 1.1, 1.18, 1.2, 1.2, 1.1, 1.05, 1.03, 1.0]); const sl = s.C.sends.filter(x => x.kind === 'sell'); ok(sl.length === 1 && /break-even/.test(s.S.closed[0]?.why), k(s) + ' ' + s.S.closed[0]?.why); return k(s); });
test('Expired signal: no buy', () => { const s = run('exp', cfg({validUntil: T0 - 1}), [1.02, 1.02, 1.03]); ok(!s.C.sends.length, k(s)); return 'no buy'; });
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' :: ' + r.notes);
