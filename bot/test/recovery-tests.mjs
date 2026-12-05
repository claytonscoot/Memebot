// Restart-recovery and transaction-state tests (MB-50, ChatGPT 10:30 PM review #10/#11/#15). Run: node bot/test/recovery-tests.mjs
// The real engine (bot/steady.mjs) runs in LIVE mode against a FAKE chain (bot/test/mock-live.mjs) and a scripted price
// feed (bot/test/mock-market.mjs). No key, no network, nothing signed. A "restart" is a second engine process reading
// the same state file and the same fake chain.
process.env.STEPADD ??= 'off'; // these scenarios predate step adds (stepadd-tests.mjs covers them)
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const T0 = Date.parse('2026-12-03T12:00:00Z'), SOLPX = 150;
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15,
  takeProfitPct: 20, stopLossPct: 15, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3,
  dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
const pos = (cost, extra = {}) => ({cost, qty: cost, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 20 * 60e3, sig: 'BuySigOriginal', capIn: cost, outSoFar: 0, parts: [], addLog: [], adds: 0, rules: 2, stopFloor: 0.9, rulesVersion: 'test',
  ctx: {conf: 81, rules: 'test'}, thesis: {cls: 'intraday', entryConf: 81, tf: {scalp: 60, intraday: 60, day: 60, swing: 60}, stopDistancePct: 10}, ...extra});
const state = (p, extra = {}) => ({mode: 'live', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0},
  totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30, ...extra}); // adoption/readiness checks off unless a test wants them
const chain = (extra = {}) => ({tok: 0, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok', ...extra});

function setup(name, {cfg = {}, st, prices, ch, raw}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbrec-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify({...baseCfg, ...cfg}));
  fs.writeFileSync(path.join(dir, 'state.json'), raw ?? JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices}));
  fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify(ch));
  return dir;
}
function run(dir, stopAt, extraEnv = {}) {
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k];
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'),
    MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0'});
  delete env.MOCK_MEMLV; Object.assign(env, extraEnv);
  if (stopAt != null) env.MOCK_STOP_AT = String(stopAt); else delete env.MOCK_STOP_AT;
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 60e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return {S: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), C: JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8')), out: r.stdout};
}
const results = [];
function test(name, fn) { try { results.push({name, ok: true, notes: fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } }
const ok = (c, m) => { if (!c) throw new Error(m); };
const buys = C => C.sends.filter(s => s.kind === 'buy'), sells = C => C.sends.filter(s => s.kind === 'sell');

test('Restart with an open trade: recovered, original cost kept, stop works', () => {
  const dir = setup('hold', {st: state(pos(10)), ch: chain({tok: 10}), prices: [1, 1.01, 1, 0.99]});
  let {S, C} = run(dir); ok(S.pos && S.pos.qty === 10 && S.pos.cost === 10 && S.pos.capIn === 10 && S.pos.sig === 'BuySigOriginal', 'position not recovered as it was: ' + JSON.stringify(S.pos && {q: S.pos.qty, c: S.pos.cost, s: S.pos.sig}));
  ok(buys(C).length === 0 && sells(C).length === 0, 'nothing should be sent: ' + C.sends.length);
  // second process (restart), price falls through the 0.9 stop
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices: [1, 1, 0.95, 0.89, 0.88]})); fs.rmSync(path.join(dir, 'script.json.ptr'), {force: true});
  ({S, C} = run(dir)); ok(!S.pos && sells(C).length === 1 && buys(C).length === 0, 'expected exactly one sell and no buy, got ' + sells(C).length + '/' + buys(C).length);
  const rec = S.positions.at(-1); ok(rec && rec.capIn === 10 && Math.abs(rec.pnl - (0.89 * 10 - 10)) < 0.05, 'whole-trade record wrong: ' + JSON.stringify(rec && {capIn: rec.capIn, pnl: rec.pnl}));
  ok(rec.ctx?.conf === 81, 'entry confidence lost: ' + rec.ctx?.conf);
  return 'kept cost $10 and buy signature, one sale at the stop (0.89), whole trade ' + rec.pnl.toFixed(2) + ', entry confidence 81 kept';
});
test('Restart while a SELL is pending that did land: booked from its transaction, not sold twice', () => {
  const st = state(pos(10), {pendingTx: {sig: 'SellX', kind: 'sell', why: 'Stop loss', sentAt: T0 - 30e3}});
  const dir = setup('psell', {st, ch: chain({tok: 0, txs: {SellX: {state: 'landed', amounts: {sol: 9.2 / SOLPX, tok: -10}}}}), prices: [0.92, 0.9, 0.85, 0.8]});
  const {S, C} = run(dir); ok(!S.pos, 'position should be closed'); ok(C.sends.length === 0, 'nothing may be sent again: ' + C.sends.length);
  const last = S.closed[0]; ok(last && /confirmed late/.test(last.why) && Math.abs(last.out - 9.2) < 0.01 && last.sig === 'SellX', 'sale not booked from the tx: ' + JSON.stringify(last && {why: last.why, out: last.out, sig: last.sig}));
  return 'booked $9.20 from the landed transaction, zero new sends';
});
test('Restart while a BUY is pending that did land: position booked from the chain, no second buy', () => {
  const st = state(null, {pendingTx: {sig: 'BuyX', kind: 'buy', why: 'test', sentAt: T0 - 30e3}});
  const dir = setup('pbuy', {st, ch: chain({tok: 10, txs: {BuyX: {state: 'landed', amounts: {sol: -10 / SOLPX, tok: 10}}}}), prices: [1, 1.01, 1.02, 1.0]});
  const {S, C} = run(dir); ok(S.pos && Math.abs(S.pos.cost - 10) < 0.01 && S.pos.qty === 10 && S.pos.sig === 'BuyX' && S.pos.lateBooked, 'not booked from tx: ' + JSON.stringify(S.pos && {c: S.pos.cost, q: S.pos.qty, s: S.pos.sig}));
  ok(buys(C).length === 0, 'second buy sent: ' + buys(C).length);
  return 'cost $10.00 and 10 coins from the transaction, no second buy';
});
test('Outcome unknown: nothing else is sent until it is known (even when the stop is hit)', () => {
  const st = state(pos(10), {pendingTx: {sig: 'SellU', kind: 'sell', why: 'Stop loss', sentAt: T0 - 30e3}});
  const dir = setup('punk', {st, ch: chain({tok: 10, txs: {SellU: {state: 'unknown'}}}), prices: [0.89, 0.85, 0.8, 0.75]});
  const {S, C} = run(dir); ok(C.sends.length === 0, 'sent while unknown: ' + C.sends.length); ok(S.pos && S.pendingTx?.sig === 'SellU', 'pending record lost');
  return 'zero sends while the first sell is unresolved; position and pending record kept';
});
test('Pending BUY expired: cash released, no position invented', () => {
  const st = state(null, {pendingTx: {sig: 'BuyE', kind: 'buy', why: 'test', sentAt: T0 - 120e3}});
  const dir = setup('pexp', {st, ch: chain({txs: {BuyE: {state: 'expired'}}}), prices: [1, 1, 1]});
  const {S} = run(dir); ok(!S.pos && !S.pendingTx, 'expected no position and no pending tx');
  return 'expired buy cleared, no position created';
});
test('Restart after a partial sale: remaining coins, cost and sale proceeds kept', () => {
  const dir = setup('part', {st: state(pos(10)), ch: chain({tok: 10}), prices: [1, 1.05, 1.1, 1.16, 1.2, 1.18, 1.15, 1.12, 1.09, 1.05]});
  let {S, C} = run(dir, 5); // stops right after the third was sold at +15%
  ok(S.pos && Math.abs(S.pos.qty - 10 * 2 / 3) < 1e-6 && S.pos.capIn === 10 && S.pos.outSoFar > 3.8, 'after partial: ' + JSON.stringify(S.pos && {q: S.pos.qty, cap: S.pos.capIn, out: S.pos.outSoFar}));
  const floorBefore = S.pos.stopFloor;
  ({S, C} = run(dir)); // restart: carries on from price 6
  ok(!S.pos && sells(C).length === 2 && buys(C).length === 0, 'expected 2 sells total and no buy: ' + sells(C).length);
  const sold = sells(C).reduce((a, s) => a + s.qty, 0); ok(Math.abs(sold - 10) < 1e-6, 'sold quantity should be 10: ' + sold);
  const rec = S.positions.at(-1); ok(rec.capIn === 10 && rec.partials.length === 1 && rec.pnl > 0.8, 'whole-trade record: ' + JSON.stringify({cap: rec.capIn, parts: rec.partials.length, pnl: rec.pnl}));
  return 'third sold before restart, rest after (' + sells(C)[1].price + '); 10 of 10 coins sold once; floor before restart ' + floorBefore?.toFixed?.(3) + '; whole trade +' + rec.pnl.toFixed(2);
});
test('Restart keeps a raised stop (never lowered)', () => {
  const dir = setup('floor', {st: state(pos(10, {stopFloor: 0.97, peak: 1.06})), ch: chain({tok: 10}), prices: [1.0, 0.98, 0.965, 0.95]});
  const {S, C} = run(dir); ok(!S.pos && sells(C).length === 1 && sells(C)[0].price === 0.965, 'should sell at 0.965 under the 0.97 floor, got ' + JSON.stringify(sells(C)));
  return 'sold at 0.965 under the saved 0.97 floor (the default 0.90 stop was not used)';
});
test('Position on file but no coins on chain: held as unresolved, never booked as a $0 sale', () => {
  const dir = setup('zero', {st: state(pos(10)), ch: chain({tok: 0}), prices: [1, 0.89, 0.85]});
  const {S} = run(dir); ok(S.pos && S.pos.unresolved, 'expected unresolved position'); ok(S.closed.length === 0, 'a sale was booked: ' + S.closed.length);
  return 'marked unresolved (' + S.pos.unresolved.why.slice(0, 50) + '), no sale booked';
});
test('Coins on chain with no position file: adopted with cost UNKNOWN, not the current value as real cost', () => {
  const dir = setup('adopt', {st: state(null, {adoptAt: 0}), ch: chain({tok: 10}), prices: [1, 1, 1, 1]});
  const {S, C} = run(dir); ok(S.pos && S.pos.adopted && S.pos.costUnknown === true, 'expected adopted with unknown cost: ' + JSON.stringify(S.pos && {a: S.pos.adopted, u: S.pos.costUnknown}));
  ok(buys(C).length === 0, 'bought instead of adopting');
  return 'adopted 10 coins, costUnknown = true (' + S.pos.costSource + ')';
});
test('Damaged state file: the last good copy (.bak) is loaded, the position is not lost', () => {
  const dir = setup('bak', {raw: '{"mode":"live","pos":{"cost":10,"qty"', ch: chain({tok: 10}), prices: [1, 1.01, 1]});
  fs.writeFileSync(path.join(dir, 'state.json.bak'), JSON.stringify(state(pos(10))));
  const {S, C} = run(dir); ok(S.pos && S.pos.qty === 10 && S.pos.capIn === 10, 'position lost'); ok(/damaged/.test(S.alert || ''), 'no alert: ' + S.alert);
  ok(fs.existsSync(path.join(dir, 'state.json.bad')), 'damaged copy not kept'); ok(C.sends.length === 0, 'sent something');
  return 'position recovered from .bak, alert raised, damaged file kept as .bad';
});
test('Saves are atomic: no temp file left, state always parses, a .bak exists', () => {
  const dir = setup('atomic', {st: state(pos(10)), ch: chain({tok: 10}), prices: Array.from({length: 40}, (_, k) => 1 + (k % 3) / 100)});
  run(dir); ok(!fs.existsSync(path.join(dir, 'state.json.tmp')), 'temp file left'); JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  ok(fs.existsSync(path.join(dir, 'state.json.bak')), 'no .bak'); JSON.parse(fs.readFileSync(path.join(dir, 'state.json.bak'), 'utf8'));
  return 'state and .bak both valid JSON, no temp file';
});
test('Repeated restarts (5x) while holding: one position, no sends, cost unchanged', () => {
  const dir = setup('rep', {st: state(pos(10)), ch: chain({tok: 10}), prices: Array.from({length: 25}, () => 1)});
  let r; for (let k = 1; k <= 5; k++) r = run(dir, k * 5);
  ok(r.S.pos && r.S.pos.cost === 10 && r.S.pos.qty === 10 && r.C.sends.length === 0, 'state drifted: ' + JSON.stringify({c: r.S.pos?.cost, q: r.S.pos?.qty, sends: r.C.sends.length}));
  return '5 restarts, position identical, zero sends';
});

test('Memory-critical buy is DEFERRED, not queued: nothing sent, then a fresh check buys at the new price', () => {
  const cfg = {buyNowId: 'T1', rugGuard: false, maxBuysPerDay: 4};
  const dir = setup('mdef', {cfg, st: state(null, {cash: 100}), ch: chain({sol: 1}), prices: [1, 1, 1, 1, 1]});
  let {S, C} = run(dir, null, {MOCK_MEMLV: '3'});
  ok(buys(C).length === 0, 'bought while memory critical: ' + buys(C).length);
  ok(S.memDeferrals?.n >= 1 && !S.pendingTx, 'deferral not recorded: ' + JSON.stringify(S.memDeferrals) + ' waiting=' + S.waiting);
  ok(!S.reservation && !(S.cashReserved > 0), 'a cash reservation was kept');
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices: [1.03, 1.03, 1.03]})); fs.rmSync(path.join(dir, 'script.json.ptr'), {force: true});
  ({S, C} = run(dir));
  ok(buys(C).length === 1 && Math.abs(buys(C)[0].price - 1.03) < 1e-9, 'expected one fresh buy at 1.03, got ' + JSON.stringify(buys(C).map(b => b.price)));
  return 'deferred ' + S.memDeferrals.n + 'x with zero sends and no reservation; after recovery one buy at the NEW price 1.03 (not the old 1.00)';
});

test('Stale prices after a restart while holding: no sale on old data, stop kept, one sale when a fresh price is under the stop', () => {
  const dir = setup('stale1', {st: state(pos(10)), ch: chain({tok: 10}), prices: [null, null, null, null, null, null, 0.88, 0.87]});
  const {S, C} = run(dir);
  ok(sells(C).length === 1 && buys(C).length === 0, 'expected exactly one sell, got ' + sells(C).length + ' / buys ' + buys(C).length);
  ok(Math.abs(sells(C)[0].price - 0.88) < 1e-9, 'sold at ' + sells(C)[0].price + ', not the first fresh price 0.88');
  return '90 s with no price: nothing sent; first fresh price 0.88 (under the 0.9 stop) sold once at 0.88';
});
test('Price feed goes stale while a raised stop (profit lock) is armed: the lock survives and fires on the fresh price', () => {
  const dir = setup('stale2', {st: state(pos(10, {stopFloor: 0.97, peak: 1.08, last: 1.05})), ch: chain({tok: 10}), prices: [1.05, null, null, null, null, null, null, 0.96, 0.95]});
  const {S, C} = run(dir);
  ok(sells(C).length === 1 && Math.abs(sells(C)[0].price - 0.96) < 1e-9, 'expected one sale at 0.96, got ' + JSON.stringify(sells(C).map(x => x.price)));
  return 'lock 0.97 kept through a 90 s outage, sold once at 0.96';
});
test('No buy on a stale price: a buy signal with no fresh price sends nothing', () => {
  const dir = setup('stale3', {cfg: {buyNowId: 'T2', rugGuard: false, maxBuysPerDay: 4}, st: state(null, {cash: 100}), ch: chain({sol: 1}), prices: [null, null, null, null]});
  const {C} = run(dir); ok(buys(C).length === 0, 'bought with no price: ' + buys(C).length);
  return 'zero buys while no price is available';
});

const pass = results.filter(r => r.ok).length;
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' :: ' + r.notes);
console.log(pass + ' of ' + results.length + ' passed');
fs.writeFileSync(path.join(HERE, 'recovery-results.json'), JSON.stringify({at: new Date().toISOString(), results}, null, 1));
process.exit(pass === results.length ? 0 : 1);
