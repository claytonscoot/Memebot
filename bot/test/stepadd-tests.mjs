// Isolated tests of the exit/profit rules in bot/steady.mjs (run: node bot/test/profit-tests.mjs).
// Each test starts the real bot engine in PAPER mode with a scripted price feed (bot/test/mock-market.mjs):
// no wallet, no key, no network, nothing signed. Every live-trading variable is removed from the environment.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const T0 = Date.parse('2026-12-03T12:00:00Z');
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15,
  takeProfitPct: 20, stopLossPct: 15, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3,
  dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
// hourly bars [t, high, low, close] whose high/low - 1 = rangePct
const fixBars = rangePct => Array.from({length: 24}, (_, k) => [T0 - (24 - k) * 3.6e6, 1 + rangePct / 100, 1, 1]);
function pos(cost, extra = {}) { return {cost, qty: cost, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 20 * 60e3, sig: null, capIn: cost, outSoFar: 0, parts: [], addLog: [], adds: 0, rules: 2, stopFloor: 0.9, rulesVersion: 'test', ...extra}; }
function state(p, extra = {}) { return {mode: 'paper', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], hist: [], curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, ...extra}; }
const thesis = (cls = 'intraday', extra = {}) => ({cls, entryConf: 60, tf: {scalp: 60, intraday: 60, day: 60, swing: 60}, stopDistancePct: 10, ...extra});

function run(dir, stopAt) {
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k];
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0'});
  if (stopAt != null) env.MOCK_STOP_AT = String(stopAt); else delete env.MOCK_STOP_AT;
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 60e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
}
function setup(name, {cfg = {}, st, prices, info}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbtest-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify({...baseCfg, ...cfg}));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices, info}));
  return dir;
}
// for add tests: an hour of rising prices (1h trend up) and a healthy market reading, so confidence is 85
const upHist = () => Array.from({length: 70}, (_, k) => [T0 - (70 - k) * 60e3, 0.93 + 0.07 * k / 70]);
const addState = (cost, entryConf) => state(pos(cost, {thesis: thesis('intraday', {entryConf})}), {hist: upHist(), market: {up1h: 0.6, med1h: 1, at: T0}});
const results = [];
function test(name, plain, fn) {
  try { const notes = fn(); results.push({name, plain, ok: true, notes}); }
  catch (e) { results.push({name, plain, ok: false, notes: e.message}); }
}
const ok = (c, m) => { if (!c) throw new Error(m); };
// stepadd-v1 tests (env STEPADD=on is set below)
process.env.STEPADD = 'on';
test('stepadd: adds $10 at +15% and +30%, each with its own trail', 'Price climbs to +32%: two $10 adds',
  () => { const S = run(setup('SA1', {cfg: {maxBuysPerDay: 10}, st: addState(10, 60), prices: [1, 1.05, 1.1, 1.16, 1.2, 1.25, 1.31, 1.32]}));
    const st = (S.pos?.addLog || []).filter(a => a.v === 'stepadd-v1');
    ok(st.length === 2, 'expected 2 step adds, got ' + st.length + ' ' + JSON.stringify(S.pos?.addLog)); ok(S.pos.tranches.length === 2, 'two tranches');
    ok(Math.abs(S.pos.entry - 1) < 1e-9, 'entry must stay the first-buy price: ' + S.pos.entry); return 'adds at ' + st.map(a => '+' + a.step + '%').join(', '); });
test('stepadd: a whole-trade exit sells the adds too', 'Add at +15%, then the price falls through the main stops: everything is sold, nothing left behind',
  () => { const S = run(setup('SA2', {cfg: {maxBuysPerDay: 10}, st: addState(10, 60), prices: [1, 1.1, 1.16, 1.2, 1.1, 1.0, 0.9, 0.85, 0.8]}));
    ok(!S.pos, 'position should be closed'); const cost = (S.closed || []).reduce((a, t) => a + t.cost, 0);
    ok(cost > 19, 'sold cost should include the $10 add: ' + cost.toFixed(2)); return 'sold cost ' + cost.toFixed(2); });
test('wkstop: a trade bought under the weekly-low rule holds through its stop, sells at the weekly low', 'Stop at -10% is held; -31% breaks the -30% level and sells',
  () => { process.env.STEPADD = 'off'; const st = addState(10, 60); st.pos.wkStop = {v: 'wkstop-v1', weekLow: 0.5, level: 0.7, byLow: false}; st.pos.stopFloor = 0.9;
    const S = run(setup('WK1', {cfg: {maxBuysPerDay: 10}, st, prices: [1, 0.95, 0.88, 0.8, 0.75, 0.72]}));
    ok(S.pos, 'should still hold at -28%: ' + JSON.stringify((S.closed || []).map(t => t.why)));
    const S2 = run(setup('WK2', {cfg: {maxBuysPerDay: 10}, st, prices: [1, 0.88, 0.8, 0.69, 0.68]}));
    ok(!S2.pos && /^Weekly-low stop/.test(S2.closed?.[0]?.why || ''), 'should sell at the weekly-low level: ' + JSON.stringify((S2.closed || []).map(t => t.why)));
    return 'held at -28%, sold: ' + S2.closed[0].why; });
test('stepadd: off with STEPADD=off', 'Switched off: no step add', () => { process.env.STEPADD = 'off'; const S = run(setup('SA3', {cfg: {maxBuysPerDay: 10}, st: addState(10, 60), prices: [1, 1.1, 1.16, 1.2]}));
    ok(!(S.pos?.addLog || []).some(a => a.v === 'stepadd-v1'), 'no step add expected'); return 'none'; });
const pass = results.filter(r => r.ok).length;
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + '\n     ' + r.plain + '\n     -> ' + r.notes);
console.log(`\n${pass} of ${results.length} passed`); process.exit(pass === results.length ? 0 : 1);
