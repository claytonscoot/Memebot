// Isolated tests of the exit/profit rules in bot/steady.mjs (run: node bot/test/profit-tests.mjs).
// Each test starts the real bot engine in PAPER mode with a scripted price feed (bot/test/mock-market.mjs):
// no wallet, no key, no network, nothing signed. Every live-trading variable is removed from the environment.
process.env.STEPADD ??= 'off'; // these scenarios predate step adds (stepadd-tests.mjs covers them)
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
const near = (a, b, tol = 0.003) => Math.abs(a - b) <= tol;
const sales = S => [...S.closed].reverse(); // oldest first
const f2 = v => v.toFixed(2), f4 = v => v.toFixed(4);

test('A third at +15%, then the half-gain lock', 'A $10 trade rises to +20%: sells a third at +15%, keeps half the best gain on the rest',
  () => { const S = run(setup('A', {st: state(pos(10)), prices: [1, 1.05, 1.1, 1.16, 1.2, 1.18, 1.15, 1.12, 1.09, 1.05]}));
    const s = sales(S); ok(s.length === 2, 'expected 2 sales, got ' + s.length);
    ok(s[0].partial && /third off at \+15%/.test(s[0].why) && s[0].exit === 1.16, 'first sale should be a third at 1.16: ' + s[0].why + ' @' + s[0].exit);
    ok(/Trailing stop/.test(s[1].why) && s[1].exit === 1.09, 'rest should sell at 1.09 by the trailing stop: ' + s[1].why + ' @' + s[1].exit);
    ok(!S.pos && S.positions[0].pnl > 1, 'whole trade should make > $1: ' + S.positions[0].pnl);
    return 'third sold at +16%, rest at +9% (lock was +10%), whole trade ' + (S.positions[0].pnl >= 0 ? '+$' : '-$') + f2(Math.abs(S.positions[0].pnl)); });

test('Half-gain lock on a small trade', 'A $5 trade peaks at +12% then falls: sells around +6%, not at break-even',
  () => { const S = run(setup('B', {st: state(pos(5)), prices: [1, 1.04, 1.08, 1.12, 1.1, 1.07, 1.061, 1.055, 1.0]}));
    const s = sales(S); ok(s.length === 1 && !s[0].partial, 'expected one full sale, got ' + s.length);
    ok(s[0].exit === 1.055 && /Trailing stop/.test(s[0].why), 'should sell at 1.055 (lock 1.06): ' + s[0].why + ' @' + s[0].exit);
    ok(S.positions[0].pnl > 0, 'should be a profit: ' + S.positions[0].pnl);
    return 'sold at +5.5% (lock +6%), profit +$' + f2(S.positions[0].pnl) + ' after fees'; });

test('Break-even floor is entry +1.5%', 'After a partial sale the rest can never be sold under +1.5% (old floor was +0.5%)',
  () => { const S = run(setup('C', {cfg: {minProfitUsd: 0.3}, st: state(pos(10), {tune: {tp1: 5}}), prices: [1, 1.03, 1.055, 1.04, 1.02, 1.016, 1.014, 1.0]}));
    const s = sales(S); ok(s.length === 2 && s[0].partial, 'expected a partial then a full sale, got ' + s.map(x => x.why).join(' | '));
    ok(s[1].exit === 1.014 && /break-even \(\+1\.5%\)/.test(s[1].why), 'rest should sell at 1.014, just under +1.5%: ' + s[1].why + ' @' + s[1].exit);
    return 'held at +1.6%, sold at +1.4% ("' + s[1].why + '")'; });

test('Early profit lock on a calm coin', 'A new trade on a coin that moves ~2.6% an hour: lock arms at +4% instead of +8%',
  () => { const st = state(pos(10, {at: T0 - 2 * 60e3, thesis: thesis('intraday')}), {bars: {at: T0, h1: fixBars(2.6), d1: []}});
    const S = run(setup('D', {st, prices: [1, 1.02, 1.045, 1.03, 1.025, 1.02, 1.0]}));
    const s = sales(S), p = S.positions?.[0]; ok(s.length === 1 && s[0].exit === 1.02, 'should sell at 1.02 (lock ~+2.25%): ' + s.map(x => x.why + ' @' + x.exit).join(' | '));
    const plan = S.log.map(x => x[1]).find(m => /Exit plan sized/.test(m)) || '';
    ok(/profit lock from \+4%/.test(plan) && /a third at \+8%/.test(plan) && /-3\.9%/.test(plan), 'plan should be stop -3.9%, lock +4%, third +8%: ' + plan);
    return 'plan: stop -3.9%, lock from +4%, third at +8%. Sold at +2% after peaking at +4.5%'; });

test('Same coin path without the calm-coin plan', 'Control for the test above: with the normal +8% lock it does NOT sell on that dip',
  () => { const S = run(setup('D2', {st: state(pos(10)), prices: [1, 1.02, 1.045, 1.03, 1.025, 1.02, 1.0]}));
    ok(S.closed.length === 0 && S.pos, 'should still be holding, sold: ' + S.closed.map(x => x.why).join(' | '));
    return 'still holding at +0% (stop -10%)'; });

test('Partial sale skipped when the gain is too small', 'A $5 trade at +17% (gain under $1): no third is sold, the lock still protects it',
  () => { const S = run(setup('E', {st: state(pos(5)), prices: [1, 1.08, 1.16, 1.17, 1.12, 1.09, 1.08, 1.0]}));
    const s = sales(S); ok(s.length === 1 && !s[0].partial, 'expected only one full sale: ' + s.map(x => x.why).join(' | '));
    ok(s[0].exit === 1.08 && /Trailing stop/.test(s[0].why), 'should sell at 1.08 (lock +8.5%): ' + s[0].why + ' @' + s[0].exit);
    return 'no third sold (owner\'s $1 minimum), whole trade sold at +8% by the lock'; });

test('An open trade\'s stop is never widened', 'An older trade with a -6.5% stop on a wild coin: the new sizing wants -10% but the stop stays at -6.5%',
  () => { const st = state(pos(10, {stopFloor: 0.935, at: T0 - 5 * 3.6e6}), {bars: {at: T0, h1: fixBars(13), d1: []}});
    const S = run(setup('F', {st, prices: [1, 0.99, 0.95, 0.94, 0.934, 0.9]}));
    const s = sales(S), plan = S.log.map(x => x[1]).find(m => /Exit plan sized/.test(m)) || '';
    ok(s.length === 1 && s[0].exit === 0.934 && /Stop loss/.test(s[0].why), 'should stop out at 0.934: ' + s.map(x => x.why + ' @' + x.exit).join(' | '));
    ok(/-6\.5%/.test(plan), 'plan line should keep -6.5%: ' + plan);
    return 'stop stayed at -6.5%, sold at -6.6%'; });

test('-10% stop cap on a new trade', 'A new trade on a wild coin gets the widest allowed stop, -10%, never more',
  () => { const st = state(pos(10, {at: T0 - 2 * 60e3, stopFloor: 0.95, thesis: thesis('intraday')}), {bars: {at: T0, h1: fixBars(13), d1: []}});
    const S = run(setup('G', {st, prices: [1, 0.97, 0.94, 0.92, 0.905, 0.899, 0.85]}));
    const s = sales(S); ok(s.length === 1 && s[0].exit === 0.899 && /stop set at -10.0%/.test(s[0].why), 'should sell at 0.899 with the -10% cap: ' + s.map(x => x.why + ' @' + x.exit).join(' | '));
    ok(s[0].pnl > -1.3, 'loss should be about $1.0-1.2: ' + s[0].pnl);
    return 'sold at -10.1%, loss $' + f2(-s[0].pnl) + ' on $10'; });

test('Crash / rug exit is immediate', 'A 45% drop in one 15-second step sells everything at once',
  () => { const S = run(setup('H', {st: state(pos(10)), prices: [1, 1.01, 0.55, 0.5]}));
    const s = sales(S); ok(s.length === 1 && /Crashed/.test(s[0].why) && s[0].exit === 0.55, 'should sell at 0.55 as a crash: ' + s.map(x => x.why + ' @' + x.exit).join(' | '));
    return 'sold on the first crashed price ("' + s[0].why + '")'; });

test('Restart keeps the profit lock', 'The bot restarts after the peak: the new copy still knows the high and sells at the lock',
  () => { const dir = setup('I', {st: state(pos(5)), prices: [1, 1.04, 1.08, 1.12, 1.1, 1.07, 1.055, 1.0]});
    const S1 = run(dir, 4); ok(S1.pos && S1.pos.locked && near(S1.pos.stopFloor, 1.06), 'after the first run: locked stop 1.06 expected, got ' + S1.pos?.stopFloor);
    const S = run(dir); const s = sales(S); ok(s.length === 1 && s[0].exit === 1.055, 'second run should sell at 1.055: ' + s.map(x => x.why + ' @' + x.exit).join(' | '));
    ok(S.runs === 2, 'should be 2 runs: ' + S.runs);
    return 'stop +6% saved across the restart, sold at +5.5%'; });

test('Add to a winner raises the stop', 'A winning trade pulls back 3%, holds, makes a new high: adds half the first buy, stop goes to the new average +1.5%',
  () => { const S = run(setup('J1', {cfg: {maxBuysPerDay: 10}, st: addState(10, 50), prices: [1, 1.03, 1.06, 1.08, 1.07, 1.05, 1.045, 1.06, 1.085, 1.09, 1.095]}));
    const p = S.pos; ok(p && p.adds === 1 && p.addLog.length === 1, 'expected one add: ' + S.addWhy);
    ok(p.minStop >= p.entry * 1.015 - 1e-9, 'stop after the add should be >= average +1.5%: ' + p.minStop + ' vs avg ' + p.entry);
    return 'added $' + f2(p.addLog[0].cost) + ' at +' + ((p.addLog[0].entry - 1) * 100).toFixed(1) + '%; new average +' + ((p.entry - 1) * 100).toFixed(1) + '%, stop raised to +' + ((p.minStop - 1) * 100).toFixed(1) + '% (above the new average)'; });

test('No add that would shrink locked-in profit', 'A trade with profit already protected: an add that would cut that protection by more than 20% is refused',
  () => { const S = run(setup('J2', {cfg: {maxBuysPerDay: 10}, st: addState(5, 50), prices: [1, 1.1, 1.2, 1.18, 1.16, 1.17, 1.21, 1.22]}));
    ok(S.pos && !S.pos.adds, 'should not have added'); ok(/cut the protected profit/.test(S.addWhy || ''), 'reason should be protected profit: ' + S.addWhy);
    return '"' + S.addWhy + '"'; });

test('addwin-v1: confidence no longer has to rise since the buy', 'Bought at confidence 90, now 85 (still 75+): the add is allowed after a held pullback and a new high',
  () => { const S = run(setup('J3', {cfg: {maxBuysPerDay: 10}, st: addState(10, 90), prices: [1, 1.03, 1.06, 1.08, 1.07, 1.05, 1.045, 1.06, 1.085, 1.09, 1.095]}));
    ok(!/has not risen/.test(S.addWhy || ''), 'confidence-rise check should be off: ' + S.addWhy); ok(S.pos && S.pos.adds >= 1, 'should have added: ' + S.addWhy);
    return '"' + S.addWhy + '"'; });

// ---- Dec 3 rules k/l: single-tick spike vs real moves (profit-lock high) ----
test('One-tick spike does not arm the profit lock', 'Price jumps +12% for one reading and falls straight back: the high counts only +4% until confirmed, no lock, no sale',
  () => { const S = run(setup('S1', {st: state(pos(10)), prices: [1, 1, 1.12, 1.01, 1.01, 1.0, 1.0]}));
    ok(S.pos, 'should still hold, sold: ' + (S.closed[0]?.why || ''));
    ok(near(S.pos.peak, 1.04, 0.001), 'counted high should be 1.04, got ' + S.pos.peak); ok(near(S.pos.rawPeak, 1.12, 0.001), 'raw high kept 1.12: ' + S.pos.rawPeak);
    ok(!S.pos.locked, 'lock should not be armed');
    return 'still holding; counted high +4%, raw high +12% kept for the record'; });
test('A real fast rise still arms the lock', 'Price climbs +5%, +9%, +12%, holds, then falls: lock arms from the confirmed +12% and sells around +6%',
  () => { const S = run(setup('S2', {st: state(pos(10)), prices: [1, 1.05, 1.09, 1.12, 1.12, 1.1, 1.07, 1.055]}));
    const s = sales(S); ok(s.length === 1 && /Trailing stop/.test(s[0].why), 'expected one lock sale: ' + s.map(x => x.why));
    ok(s[0].exit === 1.055, 'should sell at 1.055 (lock 1.06): @' + s[0].exit);
    return 'sold at +5.5% by the lock armed from the confirmed high'; });
test('A jump confirmed by the next reading counts in full', 'Price jumps +12% and STAYS there: the second reading confirms it, the lock arms at +6%',
  () => { const S = run(setup('S3', {st: state(pos(10)), prices: [1, 1, 1.12, 1.12, 1.1, 1.08, 1.05]}));
    const s = sales(S); ok(s.length === 1 && s[0].exit === 1.05, 'should sell at 1.05 (lock 1.06): ' + s.map(x => x.why + ' @' + x.exit));
    return 'confirmed high +12%, sold at +5% under the +6% lock'; });
test('A spike never lowers an existing stop', 'A trade already locked at +3% sees a one-tick spike: the stop stays at +3% or higher',
  () => { const S = run(setup('S4', {st: state(pos(10, {stopFloor: 1.03, locked: true, peak: 1.06})), prices: [1.05, 1.05, 1.2, 1.05, 1.05, 1.05]}));
    ok(S.pos && S.pos.stopFloor >= 1.03, 'stop should stay >= 1.03: ' + S.pos?.stopFloor);
    return 'stop ' + f4(S.pos.stopFloor) + ' (was 1.03)'; });
test('A drop during confirmation still sells', 'A trade with a +3% locked stop: price spikes then crashes under the stop: it sells at once',
  () => { const S = run(setup('S5', {st: state(pos(10, {stopFloor: 1.03, locked: true, peak: 1.06})), prices: [1.05, 1.15, 1.0]}));
    ok(!S.pos && sales(S).length === 1 && sales(S)[0].exit === 1.0, 'should sell at 1.0: ' + sales(S).map(x => x.why + ' @' + x.exit));
    return 'sold at the first reading under the stop'; });

// ---- Re-entry after a winning position (rules l) ----
const winExit = (price, extra = {}) => ({mint: baseCfg.contract, price, at: T0 - 60e3, why: 'Trailing stop (locked in gain)', pnl: 0.5, ...extra});
test('No re-buy on the same signal right after a win', 'Sold at 1.05 with a profit; price stays at 1.00-1.04: the bot waits, no buy',
  () => { const S = run(setup('R1', {st: state(null, {lastWinExit: winExit(1.05)}), prices: [1, 1.02, 1.04, 1.03]}));
    ok(!S.pos, 'should not have bought'); ok(/Re-entry after a winning trade/.test(S.waiting || ''), 'waiting reason: ' + S.waiting); ok(S.lastWinExit, 'memory kept');
    return '"' + S.waiting + '"'; });
test('Price exactly at the sale price is not enough', 'Price returns to exactly 1.05: still waiting',
  () => { const S = run(setup('R2', {st: state(null, {lastWinExit: winExit(1.05)}), prices: [1.05, 1.05]}));
    ok(S.lastWinExit && /Re-entry/.test(S.waiting || ''), 'should still wait: ' + S.waiting); return 'still waiting at 1.05'; });
test('Price back above the sale re-opens buying', 'Price climbs to 1.06 (above the 1.05 sale): the re-entry block clears',
  () => { const S = run(setup('R3', {st: state(null, {lastWinExit: winExit(1.05)}), prices: [1.04, 1.06, 1.06]}));
    ok(!S.lastWinExit, 'block should clear'); ok(!/Re-entry/.test(S.waiting || ''), 'no longer waiting for re-entry: ' + S.waiting);
    return 'cleared; now waiting on: "' + (S.waiting || 'nothing') + '"'; });
test('Deep fall alone does not re-open buying', 'Price falls 15% under the sale and does not recover: still waiting (the 2x-swing exception was removed)',
  () => { const S = run(setup('R4', {st: state(null, {lastWinExit: winExit(1.05)}), prices: [1, 0.95, 0.9, 0.89, 0.9]}));
    ok(S.lastWinExit && !S.pos, 'should still wait'); return 'still waiting'; });
test('Re-entry memory survives a restart', 'The bot restarts while waiting: the new copy still remembers the winning sale',
  () => { const d = setup('R5', {st: state(null, {lastWinExit: winExit(1.05)}), prices: [1, 1.01, 1.02, 1.03]}); run(d, 2); const S = run(d);
    ok(S.lastWinExit && S.lastWinExit.price === 1.05 && S.lastWinExit.mint === baseCfg.contract, 'memory lost: ' + JSON.stringify(S.lastWinExit));
    return 'remembered sale 1.05 for ' + S.lastWinExit.mint.slice(0, 8); });
test('Memory for another coin is ignored', 'A remembered sale of a DIFFERENT coin address does not block this coin',
  () => { const S = run(setup('R6', {st: state(null, {lastWinExit: winExit(1.05, {mint: 'OtherMint'})}), prices: [1, 1.01]}));
    ok(!/Re-entry/.test(S.waiting || ''), 'should not block: ' + S.waiting); return 'not blocked by another coin\'s sale'; });
test('Whole-position result decides "winning"', 'Final sale makes +$0.07 but earlier partial sales lost money: the position lost, so no win memory',
  () => { const S = run(setup('R7', {st: state(pos(5, {qty: 5, capIn: 10, outSoFar: 2, half: true, stopFloor: 1.015, parts: [{out: 2}]})), prices: [1.02, 1.014]}));
    ok(!S.pos, 'should have sold'); ok(!S.lastWinExit, 'a losing position must not set win memory: ' + JSON.stringify(S.lastWinExit));
    return 'final part ' + f2(S.closed[0].pnl ?? 0) + ', whole position lost: no win memory'; });
test('Winning whole position sets the memory', 'Earlier partial sale +$1, final part near break-even: the whole position won, so re-entry needs price above this sale',
  () => { const S = run(setup('R8', {st: state(pos(5, {qty: 5, capIn: 10, outSoFar: 6, half: true, stopFloor: 1.015, parts: [{out: 6}]})), prices: [1.02, 1.014]}));
    ok(!S.pos && S.lastWinExit && S.lastWinExit.price === 1.014, 'win memory at 1.014 expected: ' + JSON.stringify(S.lastWinExit));
    return 'win memory at the sale price 1.014'; });

const pass = results.filter(r => r.ok).length;
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + '\n     ' + r.plain + '\n     -> ' + r.notes);
console.log(`\n${pass} of ${results.length} passed`);
if (process.env.RESULTS_OUT) fs.writeFileSync(process.env.RESULTS_OUT, JSON.stringify({at: new Date().toISOString(), pass, total: results.length, results}, null, 1));
process.exit(pass === results.length ? 0 : 1);
