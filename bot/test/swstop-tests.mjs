// Job 1d tests: swing-adjusted initial stop (swstop-v1, rules 2026-12-04g). Run: node bot/test/swstop-tests.mjs
// Part 1: the exact helpers the bot calls (bot/xs.mjs). Part 2: the real engine on a fake chain (no network, nothing signed).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {swingStopFor, swingTooBig, SWSTOP_CEIL} from '../xs.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const results = []; const test = (name, fn) => { try { results.push({name, ok: true, notes: fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };

test('Neo: 15.3% swing -> -18% stop, allowed', () => { ok(swingStopFor(15.3) === 18 && !swingTooBig(15.3), swingStopFor(15.3)); return '-18%'; });
test('5% swing -> -8% stop; 7% -> -10%; 12% -> -15%', () => { ok(swingStopFor(5) === 8 && swingStopFor(7) === 10 && swingStopFor(12) === 15, [5, 7, 12].map(swingStopFor)); return 'ok'; });
test('3% swing (the minimum the gate allows) -> -6%', () => { ok(swingStopFor(3) === 6, swingStopFor(3)); return 'ok'; });
test('15.5% allowed (stop -18%), 15.6% blocked', () => { ok(!swingTooBig(15.5) && swingTooBig(15.6) && swingStopFor(15.5) === 18, 'edge'); return 'ok'; });
test('Wild coins (38%, 100%, 371% swing): blocked, and the stop could never pass -18% anyway', () => { for (const s of [38, 100, 371]) ok(swingTooBig(s) && swingStopFor(s) === SWSTOP_CEIL, s); return 'blocked; stop capped at -18%'; });
test('No swing figure -> no swing stop (the old -10% rule applies)', () => { ok(swingStopFor(null) === null && swingStopFor(NaN) === null, 'null'); return 'ok'; });

const T0 = Date.parse('2026-12-03T12:00:00Z');
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15,
  takeProfitPct: 20, stopLossPct: 20, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3,
  dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
const pos = (extra = {}) => ({cost: 20, qty: 20, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 60e3, sig: 'BuySig', capIn: 20, outSoFar: 0, parts: [], addLog: [], adds: 0, rulesVersion: 'test',
  ctx: {conf: 81, rules: 'test'}, thesis: {cls: 'intraday', entryConf: 81, tf: {scalp: 60, intraday: 60, day: 60, swing: 60}, stopDistancePct: 10}, ...extra});
const state = p => ({mode: 'live', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0},
  totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
function run(name, st, prices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbsw-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(baseCfg)); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices})); fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify({tok: 20, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok'}));
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k];
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'),
    MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0'});
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 120e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return {S: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), C: JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8')), out: r.stdout};
}
const sw = (swing) => ({v: 'swstop-v1', swing, src: 'test', pct: swingStopFor(swing), ceil: 18});
const firstSell = C => C.sends.find(s => s.kind === 'sell');
test('Engine: Neo-like new buy (swing 15.3) holds through -15%, sells under -18%', () => {
  const {S, C} = run('neo', state(pos({swStop: sw(15.3)})), [1, 0.97, 0.9, 0.85, 0.83, 0.85, 0.83, 0.81, 0.8]);
  const s = firstSell(C); ok(s && s.price === 0.81, 'first sell ' + JSON.stringify(s)); ok(Math.abs(S.closed[0].cost - 20) < 0.01, 'whole position'); return 'held at 0.85 and 0.83, sold at 0.81';
});
test('Engine: calm new buy (swing 5) -> stop at -8%', () => {
  const {C} = run('calm', state(pos({swStop: sw(5)})), [1, 0.97, 0.93, 0.92, 0.91, 0.9]);
  const s = firstSell(C); ok(s && s.price === 0.92, 'first sell ' + JSON.stringify(s)); return 'held at 0.93, sold at 0.92 (the -8% stop)';
});
test('Engine: an open trade from before 04g (no swing stop) keeps the -10% stop', () => {
  const {C} = run('old', state(pos()), [1, 0.97, 0.93, 0.91, 0.89, 0.85]);
  const s = firstSell(C); ok(s && s.price === 0.89, 'first sell ' + JSON.stringify(s)); return 'sold at 0.89, unchanged';
});
test('Engine: the profit lock and break-even still work on a swing stop', () => {
  const {C} = run('lock', state(pos({swStop: sw(15.3)})), [1, 1.04, 1.08, 1.1, 1.09, 1.06, 1.03, 1.01, 1.0]);
  const s = firstSell(C); ok(s && s.price >= 1.0 && s.price < 1.09, 'first sell ' + JSON.stringify(s)); return 'sold at ' + s.price + ' (lock/break-even, not the -18% stop)';
});
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' | ' + r.notes : ''));
const bad = results.filter(r => !r.ok).length; console.log(results.length - bad + '/' + results.length + ' passed'); process.exit(bad ? 1 : 0);
