// rugc-v1 tests (rules 2026-12-04i): a liquidity-drop rug sell while holding needs the drop held 3 min unless price is 10%+ down. Run: node bot/test/rugc-tests.mjs
// Part 1: the exact helpers the bot calls (bot/xs.mjs). Part 2: the real engine on a fake chain (no network, nothing signed).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {swingStopFor, swingTooBig, SWSTOP_CEIL} from '../xs.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const results = []; const test = (name, fn) => { try { results.push({name, ok: true, notes: fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };

const T0 = Date.parse('2026-12-03T12:00:00Z');
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15,
  takeProfitPct: 20, stopLossPct: 20, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3,
  dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
const pos = (extra = {}) => ({cost: 20, qty: 20, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 60e3, sig: 'BuySig', capIn: 20, outSoFar: 0, parts: [], addLog: [], adds: 0, rulesVersion: 'test',
  ctx: {conf: 81, rules: 'test'}, thesis: {cls: 'intraday', entryConf: 81, tf: {scalp: 60, intraday: 60, day: 60, swing: 60}, stopDistancePct: 10}, ...extra});
const state = p => ({mode: 'live', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0},
  totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
function run(name, st, prices, liqs, xenv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbrc-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(baseCfg)); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices, liqs})); fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify({tok: 20, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok'}));
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k];
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'),
    MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0'}, xenv);
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 120e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return {S: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), C: JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8')), out: r.stdout};
}
const sw = (swing) => ({v: 'swstop-v1', swing, src: 'test', pct: swingStopFor(swing), ceil: 18});
const firstSell = C => C.sends.find(s => s.kind === 'sell');
const flat = n => Array(n).fill(1);
const L = (a, b, c) => [...Array(a).fill(500000), ...Array(b).fill(300000), ...Array(c).fill(500000)];
const rugSell = (C, S) => S.closed.some(c => /liquidity/.test(c.reason || c.why || '')) || (S.log || []).some(l => /Rug warning.*liquidity/.test(l[1] || l));
if (process.env.RUGC_ON) test('RINGS case: liquidity reads 40% low for 90 s, price flat -> no rug sell (old rule sold after 2 readings)', () => {
  const {S, C} = run('blip', state(pos({swStop: sw(15.3)})), flat(30), L(8, 6, 16)); ok(!firstSell(C), 'sold: ' + JSON.stringify(firstSell(C)) + ' ' + JSON.stringify(S.closed)); return 'held';
});
if (process.env.RUGC_ON) test('Real pull: liquidity stays 40% low for 5 min -> sells after about 3 min', () => {
  const {S, C} = run('held', state(pos({swStop: sw(15.3)})), flat(40), L(8, 32, 0)); const s = firstSell(C); ok(s, 'no sell');
  const k = C.sends.indexOf(s); ok(rugSell(C, S), 'not a rug sell: ' + JSON.stringify(S.closed[0])); const at = C.sends.find(x => x.kind === 'sell'); return 'held ' + Math.round(S.closed[0].held / 1000) + ' s from buy (drop began ~180 s), ' + ((S.log||[]).map(l => l[1]||l).find(l => /Rug warning/.test(l)) || '').slice(0, 120);
});
test('Liquidity drop + price 11% under 10-min high -> sells at once (no 3-min wait)', () => {
  const prices = [...flat(8), 0.95, 0.92, 0.89, 0.89, 0.89, 0.89, 0.89, 0.89, 0.89, 0.89];
  const {S, C} = run('fast', state(pos({swStop: sw(15.3)})), prices, L(10, 8, 0)); const s = firstSell(C); ok(s, 'no sell');
  ok(rugSell(C, S), 'not a rug sell: ' + JSON.stringify(S.closed[0])); return 'sold at ' + s.price + ', held ' + Math.round(S.closed[0].held / 1000) + ' s: ' + S.closed[0].why;
});
// minloss-v1 ($5 minimum loss before a loss-sale; $20 position, qty 20 at entry 1)
const M5 = {MINLOSS_USD: '5'};
test('minloss: -18% stop on $20 (= -$3.60) is held; sells once the loss reaches $5 (-25%)', () => {
  const {S, C} = run('ml-stop', state(pos({swStop: sw(15.3)})), [1, 0.9, 0.85, 0.81, 0.8, 0.78, 0.76, 0.74, 0.74], undefined, M5); const s = firstSell(C); ok(s && s.price === 0.74, 'first sell ' + JSON.stringify(s));
  return 'held at -19..-24%, sold at 0.74 (-$5.20): ' + S.closed[0].why; });
test('minloss: liquidity rug while down $2 is held', () => {
  const {C} = run('ml-rug', state(pos({swStop: sw(15.3)})), [...flat(8), 0.95, 0.92, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9], L(10, 8, 0), M5); ok(!firstSell(C), 'sold ' + JSON.stringify(firstSell(C))); return 'held'; });
test('minloss: freeze authority still sells at once while down only $1', () => {
  const {S, C} = run('ml-frz', state(pos({swStop: sw(15.3)})), [1, 0.97, 0.95, 0.95], undefined, {...M5, MOCK_FREEZE: '1'}); ok(firstSell(C) && /Freeze/.test(S.closed[0].why), 'not sold on freeze'); return 'sold: ' + S.closed[0].why; });
test('minloss: a winning trailing-stop sale is never held', () => {
  const {C} = run('ml-win', state(pos({swStop: sw(15.3)})), [1, 1.04, 1.08, 1.1, 1.09, 1.06, 1.03, 1.01, 1.0], undefined, M5); const s = firstSell(C); ok(s && s.price >= 1.0, 'first sell ' + JSON.stringify(s)); return 'sold at ' + s.price; });
test('minhold: a 30% drop 5 min after the buy is held; danger exit (freeze) still sells', () => {
  const now0 = T0 - 4 * 60e3; const {C} = run('mh', state(pos({at: now0, swStop: sw(15.3)})), [1, 0.85, 0.75, 0.7, 0.7, 0.7], undefined, {MINHOLD_MIN: '30', MINLOSS_USD: '0'}); ok(!firstSell(C), 'sold ' + JSON.stringify(firstSell(C)));
  const r2 = run('mh2', state(pos({at: now0, swStop: sw(15.3)})), [1, 0.97, 0.95, 0.95], undefined, {MINHOLD_MIN: '30', MOCK_FREEZE: '1'}); ok(firstSell(r2.C), 'freeze not sold'); return 'held the young loss; freeze sold'; });
test('minhold: after 30 min the normal stop works', () => {
  const {C} = run('mh3', state(pos({at: T0 - 40 * 60e3, swStop: sw(5)})), [1, 0.97, 0.93, 0.92, 0.91, 0.9], undefined, {MINHOLD_MIN: '30', MINLOSS_USD: '0'}); ok(firstSell(C), 'no sell'); return 'sold at ' + firstSell(C).price; });
test('minprofit: never up $1: a small-gain sale is held; a +$2 lock sale goes through', () => {
  const E = {MINPROFIT_USD: '1', MINLOSS_USD: '5', MINHOLD_MIN: '0'};
  const a = run('mp1', state(pos({swStop: sw(15.3)})), [1, 1.02, 1.04, 1.045, 1.04, 1.02, 1.01, 1.005, 1.0, 1.0], undefined, E); const sa = firstSell(a.C);
  ok(!sa || (sa.qty * sa.price - 20) >= 1.0, 'small gain sold ' + JSON.stringify(sa));
  const b = run('mp2', state(pos({swStop: sw(15.3)})), [1, 1.1, 1.2, 1.3, 1.35, 1.3, 1.25, 1.2, 1.15, 1.1], undefined, E); const sb = firstSell(b.C); ok(sb && sb.price >= 1.1, 'big lock not sold ' + JSON.stringify(sb));
  return 'small: ' + (sa ? 'sold at ' + sa.price : 'held') + '; big: sold at ' + sb.price; });
test('minprofit: once up $1+, the normal lock sells even if the gain has slipped under $1', () => {
  const E = {MINPROFIT_USD: '1', MINLOSS_USD: '5', MINHOLD_MIN: '0'};
  const {C} = run('mp3', state(pos({swStop: sw(15.3)})), [1, 1.04, 1.08, 1.1, 1.09, 1.06, 1.03, 1.02, 1.0, 1.0], undefined, E); const s = firstSell(C);
  ok(s && s.price >= 1.0 && s.price < 1.09, 'first sell ' + JSON.stringify(s)); return 'peak about +$2 -> sold at ' + s.price + ' by the normal lock'; });
test('rug10: liquidity warning for 5 min then clears -> held; warning for 12 min -> sells after 10', () => {
  const E = {RUGWAIT_MIN: '10', MINLOSS_USD: '0', MINHOLD_MIN: '0', MINPROFIT_USD: '0'};
  const a = run('rw1', state(pos({swStop: sw(15.3)})), flat(60), L(8, 20, 32), E); ok(!firstSell(a.C), 'blip sold ' + JSON.stringify(a.S.closed[0]));
  const b = run('rw2', state(pos({swStop: sw(15.3)})), flat(70), L(8, 62, 0), E); ok(firstSell(b.C), 'not sold');
  const why = b.S.closed[0].why; ok(/held 10 min/.test(why), why); return 'blip held; long one: ' + why + ' after ' + Math.round(b.S.closed[0].held / 60e3) + ' min'; });
test('rug10: freeze authority still sells at once', () => {
  const {S, C} = run('rw3', state(pos({swStop: sw(15.3)})), [1, 1, 1, 1], undefined, {RUGWAIT_MIN: '10', MOCK_FREEZE: '1'}); ok(firstSell(C) && /Freeze/.test(S.closed[0].why), 'not sold'); return S.closed[0].why; });
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' | ' + r.notes : ''));
const bad = results.filter(r => !r.ok).length; console.log(results.length - bad + '/' + results.length + ' passed'); process.exit(bad ? 1 : 0);
