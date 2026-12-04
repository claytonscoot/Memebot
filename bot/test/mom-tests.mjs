// Momentum mode tests (mom-v1). Run: node bot/test/mom-tests.mjs. Pure signal (bot/xs.mjs) + the real engine's exits.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {momSignal} from '../xs.mjs';
import {ltpPlan} from '../ltp.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const results = []; const test = (name, fn) => { try { results.push({name, ok: true, notes: fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const base = {price: 0.93, top: 1, lowSinceTop: 0.9, prev2m: 0.92, swing: 20, up6: 60, ch1h: 5, ch24h: 80, buy5m: 10, sell5m: 5};
test('Runner pulled back 10% (target 10% = half of a 20% swing), turned up: BUY', () => { const r = momSignal(base); ok(r.ok, r.why); ok(Math.abs(r.stop - 0.873) < 1e-9, 'stop ' + r.stop); return r.why + ', stop ' + r.stopPct.toFixed(1) + '%'; });
test('Not a runner (10% over the 6-hour low): no', () => { ok(!momSignal({...base, up6: 10}).ok, 'bought'); return 'blocked'; });
test('Down on the hour or the day: no', () => { ok(!momSignal({...base, ch1h: -1}).ok && !momSignal({...base, ch24h: -5}).ok, 'bought'); return 'blocked'; });
test('Pullback too small (3% on a 20% swing): waits', () => { const r = momSignal({...base, lowSinceTop: 0.97, price: 0.99}); ok(!r.ok && /waiting for a 10.0% pullback/.test(r.why), r.why); return r.why; });
test('Collapse (35% off the high): no', () => { const r = momSignal({...base, lowSinceTop: 0.65, price: 0.67}); ok(!r.ok && /too deep/.test(r.why), r.why); return r.why; });
test('Still falling (not 1.5% off the low): waits', () => { const r = momSignal({...base, price: 0.905}); ok(!r.ok && /turn up/.test(r.why), r.why); return r.why; });
test('More sellers than buyers: no', () => { ok(!momSignal({...base, buy5m: 3, sell5m: 9}).ok, 'bought'); return 'blocked'; });
test('Calm coin (swing 4%): pullback target is the 4% minimum', () => { const r = momSignal({...base, swing: 4, lowSinceTop: 0.955, price: 0.975, prev2m: 0.96}); ok(r.ok && r.pb === 4, r.why); return r.why; });
test('Stop is never past -18% and at least 4% under entry', () => {
  const deep = momSignal({...base, swing: 60, lowSinceTop: 0.72, price: 0.75, prev2m: 0.74}); ok(deep.ok && deep.stopPct <= 18 && Math.abs(deep.stop - 0.72 * 0.97) < 1e-9, 'deep ' + deep.stopPct);
  const shallow = momSignal({...base, swing: 8, lowSinceTop: 0.955, price: 0.99, prev2m: 0.97}); ok(shallow.ok && shallow.stopPct >= 4 - 1e-9, 'shallow ' + shallow.stopPct); return 'deep ' + deep.stopPct.toFixed(1) + '%, shallow ' + shallow.stopPct.toFixed(1) + '%'; });
test('Limit take-profit for a $20 momentum buy: whole position at +50%', () => { const p = ltpPlan({cost: 20, entry: 1, qtyRaw: 20_000_000n, dec: 6, tpPct: 50, wholeAlways: true}); ok(p.whole && p.raw === 20_000_000n && p.trigger === 1.5, JSON.stringify({w: p.whole, t: p.trigger})); return 'whole, at 1.5'; });

const T0 = Date.parse('2026-12-03T12:00:00Z');
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15, takeProfitPct: 20, stopLossPct: 20, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3, dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
const pos = (extra = {}) => ({cost: 20, qty: 20, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 60e3, sig: 'BuySig', capIn: 20, outSoFar: 0, parts: [], addLog: [], adds: 0, rulesVersion: 'test', stopFloor: 0.88,
  mom: {v: 'mom-v1', stop: 0.88, tp: 1.5}, ctx: {conf: 30, rules: 'test', mom: true}, thesis: {cls: 'intraday', entryConf: 30, tf: {scalp: 60, intraday: 60, day: 60, swing: 60}, stopDistancePct: 12}, ...extra});
const state = p => ({mode: 'live', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
function run(name, st, prices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbmom-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(baseCfg)); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices})); fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify({tok: 20, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok'}));
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k];
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'), MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0'});
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 120e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return {S: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), C: JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8'))};
}
const sells = C => C.sends.filter(s => s.kind === 'sell');
test('Engine: momentum trade rides a dip to -10% and a +40% run (no lock, no thirds), sells all at +50%', () => {
  const {S, C} = run('tp', state(pos()), [1, 0.95, 0.9, 0.95, 1.1, 1.25, 1.4, 1.3, 1.45, 1.5, 1.4]);
  const s = sells(C); ok(s.length === 1 && s[0].price === 1.5 && Math.abs(s[0].qty - 20) < 1e-6, 'sells ' + JSON.stringify(s)); ok(/Momentum take-profit/.test(S.closed[0]?.why), S.closed[0]?.why); return 'one sale of all 20 at 1.5';
});
test('Engine: momentum stop under the pullback low', () => {
  const {S, C} = run('stop', state(pos()), [1, 0.95, 0.9, 0.89, 0.87, 0.85]);
  const s = sells(C); ok(s.length === 1 && s[0].price === 0.87, 'sells ' + JSON.stringify(s)); ok(/Momentum stop/.test(S.closed[0]?.why), S.closed[0]?.why); return 'sold at 0.87 (stop 0.88)';
});
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' | ' + r.notes : ''));
const bad = results.filter(r => !r.ok).length; console.log(results.length - bad + '/' + results.length + ' passed'); process.exit(bad ? 1 : 0);
