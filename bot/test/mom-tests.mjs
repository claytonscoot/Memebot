// Momentum mode tests (mom-v1). Run: node bot/test/mom-tests.mjs. Pure signal (bot/xs.mjs) + the real engine's exits.
process.env.STEPADD ??= 'off'; // these scenarios predate step adds (stepadd-tests.mjs covers them)
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {momBreakout, momStopNow} from '../xs.mjs';
import {momLostToday, minMcBlocks} from '../xs.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const results = []; const test = (name, fn) => { try { results.push({name, ok: true, notes: fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const base = {price: 1.05, hiPrev1h: 1, low15: 0.95, up6: 60, ch1h: 5, ch24h: 80, buy5m: 300, sell5m: 200, buy1h: 1200, sell1h: 1200};
test('Runner breaks its 1-hour high on 2.5x volume with more buying: BUY', () => { const r = momBreakout(base); ok(r.ok, r.why); ok(Math.abs(r.stop - 0.9215) < 1e-9, 'stop ' + r.stop); return r.why + ', stop -' + r.stopPct.toFixed(1) + '%'; });
test('Not a runner (10% over the 6-hour low): no', () => { ok(!momBreakout({...base, up6: 10}).ok, 'bought'); return 'blocked'; });
test('Down on the hour or the day: no', () => { ok(!momBreakout({...base, ch1h: -1}).ok && !momBreakout({...base, ch24h: -5}).ok, 'bought'); return 'blocked'; });
test('Under the 1-hour high: waits', () => { const r = momBreakout({...base, price: 0.98}); ok(!r.ok && /waiting for a break/.test(r.why), r.why); return r.why; });
test('Breakout on normal volume: no', () => { const r = momBreakout({...base, buy5m: 120, sell5m: 80}); ok(!r.ok && /volume surge/.test(r.why), r.why); return r.why; });
test('More selling than buying: no', () => { ok(!momBreakout({...base, buy5m: 200, sell5m: 300}).ok, 'bought'); return 'blocked'; });
test('Stop never past -18% and at least 4% under entry', () => {
  const deep = momBreakout({...base, low15: 0.7}); ok(deep.ok && Math.abs(deep.stopPct - 18) < 1e-9, 'deep ' + deep.stopPct);
  const tight = momBreakout({...base, low15: 1.04}); ok(tight.ok && Math.abs(tight.stopPct - 4) < 1e-9, 'tight ' + tight.stopPct); return 'deep -18%, tight -4%'; });
test('Trailing stop: start, break-even at +10%, 20% under the peak from +20%, never down', () => {
  const s0 = momStopNow({entry: 1, stop: 0.9, peak: 1.05}), s1 = momStopNow({entry: 1, stop: 0.9, peak: 1.12}), s2 = momStopNow({entry: 1, stop: 0.9, peak: 1.2, keep: false}), s3 = momStopNow({entry: 1, stop: 0.9, peak: 3});
  ok(s0 === 0.9 && s1 === 1.015 && Math.abs(s2 - 1.015) < 1e-9 && Math.abs(s3 - 2.4) < 1e-9, [s0, s1, s2, s3].join()); return '0.9, 1.015, 1.015, 2.4 (peak 3x)'; });
const T0 = Date.parse('2026-12-03T12:00:00Z');
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15, takeProfitPct: 20, stopLossPct: 20, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3, dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
const pos = (extra = {}) => ({cost: 20, qty: 20, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 60e3, sig: 'BuySig', capIn: 20, outSoFar: 0, parts: [], addLog: [], adds: 0, rulesVersion: 'test', stopFloor: 0.88,
  mom: {v: 'mom-v2', stop: 0.88}, ctx: {conf: 30, rules: 'test', mom: true}, thesis: {cls: 'intraday', entryConf: 30, tf: {scalp: 60, intraday: 60, day: 60, swing: 60}, stopDistancePct: 12}, ...extra});
const state = p => ({mode: 'live', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
const DK = t => new Date(t).toLocaleDateString('en-CA', {timeZone: 'America/Chicago'}), T = Date.parse('2026-12-04T22:30:00Z');
test('No re-buy: losing momentum sale today blocks; a win, a non-momentum loss, or yesterday does not', () => {
  ok(momLostToday([{mom: true, pnl: -3.92, at: T - 12 * 60e3}], DK, T), 'PQC case not blocked');
  ok(!momLostToday([{mom: true, pnl: 0.17, at: T - 60e3}], DK, T), 'win blocked');
  ok(!momLostToday([{mom: false, pnl: -1, at: T - 60e3}], DK, T), 'normal loss blocked');
  ok(!momLostToday([{mom: true, pnl: -2, at: T - 864e5}], DK, T), 'yesterday blocked');
  ok(!momLostToday(undefined, DK, T), 'empty'); return 'ok';
});
test('minmc-v1: under $1M blocks new buys when on; owner bots spared unless all; unknown MC never blocks', () => {
  ok(minMcBlocks({on: true, all: false, screener: true, mcap: 409e3}), 'PQC $409K screener not blocked');
  ok(!minMcBlocks({on: true, all: false, screener: false, mcap: 68e3}), 'STEADY blocked with all=false');
  ok(minMcBlocks({on: true, all: true, screener: false, mcap: 68e3}), 'STEADY not blocked with all=true');
  ok(!minMcBlocks({on: true, all: true, screener: true, mcap: 1.2e6}), '$1.2M blocked');
  ok(!minMcBlocks({on: true, all: true, screener: true, mcap: NaN}), 'unknown blocked');
  ok(!minMcBlocks({on: false, all: true, screener: true, mcap: 1e3}), 'off but blocked'); return 'ok';
});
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
test('Engine: momentum trade has no cap: rides to 3x, sells on the 20% trail from the peak', () => {
  const {S, C} = run('trail', state(pos()), [1, 0.95, 1.05, 1.15, 1.3, 1.5, 1.8, 2.1, 2.4, 2.7, 3, 3, 2.8, 2.6, 2.39, 2.2]);
  const s = sells(C); ok(s.length === 1 && s[0].price === 2.39 && Math.abs(s[0].qty - 20) < 1e-6, 'sells ' + JSON.stringify(s)); ok(/trailing stop/.test(S.closed[0]?.why), S.closed[0]?.why); return 'one sale of all 20 at 2.39 (peak 3)';
});
test('Engine: up 12% then back: keep-half lock sells above break-even (keephalf-v1)', () => {
  const {S, C} = run('be', state(pos()), [1, 1.05, 1.12, 1.12, 1.08, 1.03, 1.01]);
  const s = sells(C); ok(s.length === 1 && s[0].price === 1.03, 'sells ' + JSON.stringify(s)); ok(/Keep-half/.test(S.closed[0]?.why), S.closed[0]?.why); return 'sold at 1.03 (keep-half line 1.06; was break-even 1.01)';
});
test('Engine: momentum stop under the pullback low', () => {
  const {S, C} = run('stop', state(pos()), [1, 0.95, 0.9, 0.89, 0.87, 0.85]);
  const s = sells(C); ok(s.length === 1 && s[0].price === 0.87, 'sells ' + JSON.stringify(s)); ok(/Momentum stop/.test(S.closed[0]?.why), S.closed[0]?.why); return 'sold at 0.87 (stop 0.88)';
});
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' | ' + r.notes : ''));
const bad = results.filter(r => !r.ok).length; console.log(results.length - bad + '/' + results.length + ' passed'); process.exit(bad ? 1 : 0);
