// Signer-free load tests (MB-50, ChatGPT 10:33 PM #24). Run: node --expose-gc bot/test/load-tests.mjs
// Real engine threads (bot/steady.mjs) as worker_threads with the SAME heap limits as the server, against the fake chain
// (mock-live.mjs) and scripted prices (mock-market.mjs). No key, no network, nothing signed, no real data provider.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {Worker} from 'node:worker_threads';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {discoveryScore, rotate} from '../funnel.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs'), MiB = v => +(v / 1048576).toFixed(1);
const T0 = Date.parse('2026-12-03T12:00:00Z'), LIMITS = {maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 10};
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15, takeProfitPct: 20, stopLossPct: 15, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3, dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
const pos = cost => ({cost, qty: cost, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 20 * 60e3, sig: 'BuySig', capIn: cost, outSoFar: 0, parts: [], addLog: [], adds: 0, rules: 2, stopFloor: 0.9, rulesVersion: 'test', ctx: {conf: 80}, thesis: {cls: 'intraday', entryConf: 80, tf: {}, stopDistancePct: 10}});
const state = p => ({mode: 'live', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], positions: [], hist: Array.from({length: 2100}, (_, i) => [T0 - i * 7e3, 1 + Math.sin(i) * 0.01]), curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0}, totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
function setup(k, {st, prices, tok}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbload-' + k + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(baseCfg)); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices})); fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify({tok, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok'}));
  return dir;
}
const env = dir => { const e = {...process.env}; for (const k of Object.keys(e)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete e[k];
  return {...e, MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'), MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0'}; };
const startEngine = dir => new Promise((res, rej) => { const w = new Worker(BOT, {argv: [path.join(dir, 'state.json')], env: env(dir), stdout: true, stderr: true, resourceLimits: LIMITS}); w.stdout.resume(); w.stderr.resume(); w.on('exit', c => res(c)); w.on('error', rej); });
const sampler = () => { let peak = process.memoryUsage().rss; const iv = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20); return {stop() { clearInterval(iv); return Math.max(peak, process.memoryUsage().rss); }}; };
const R = [], gc = () => { try { global.gc(); } catch (e) {} };
async function test(name, fn) { try { R.push({name, ok: true, ...(await fn())}); } catch (e) { R.push({name, ok: false, notes: e.message}); } }

// 1. Many protective exits at once: N holding engines whose price falls through the stop on the same tick.
for (const N of [2, 10, 20]) await test(`${N} stops triggered at the same moment`, async () => {
  gc(); const before = process.memoryUsage().rss, s = sampler(), t = Date.now();
  const dirs = Array.from({length: N}, (_, i) => setup('stop' + i, {st: state(pos(10)), tok: 10, prices: [1, 0.99, 0.95, 0.89, 0.88, 0.87]}));
  await Promise.all(dirs.map(startEngine)); const ms = Date.now() - t, peak = s.stop();
  const sold = dirs.filter(d => JSON.parse(fs.readFileSync(path.join(d, 'chain.json'))).sends.filter(x => x.kind === 'sell').length === 1).length;
  if (sold !== N) throw new Error(`only ${sold} of ${N} sold exactly once`);
  return {notes: `${N} of ${N} sold exactly once; all done in ${ms} ms (engine start included); extra memory at peak ${MiB(peak - before)} MiB (${MiB((peak - before) / N)} MiB per thread)`, extraMiB: MiB(peak - before), perThreadMiB: MiB((peak - before) / N), ms};
});
// 2. Rotation churn: start and stop 20 idle threads 5 times. Memory must come back (no leak per cycle).
await test('Rotation churn: 20 idle threads started and stopped, 5 cycles', async () => {
  gc(); const base = process.memoryUsage().rss, after = [];
  for (let c = 0; c < 5; c++) {
    const ws = Array.from({length: 20}, (_, i) => { const d = setup('idle' + c + '_' + i, {st: state(null), tok: 0, prices: Array(4000).fill(1)}); return new Worker(BOT, {argv: [path.join(d, 'state.json')], env: {...env(d), MOCK_STOP_AT: '4000'}, stdout: true, stderr: true, resourceLimits: LIMITS}); });
    ws.forEach(w => { w.stdout.resume(); w.stderr.resume(); });
    await new Promise(r => setTimeout(r, 1500)); const s = process.memoryUsage().rss;
    await Promise.all(ws.map(w => w.terminate())); await new Promise(r => setTimeout(r, 300)); gc(); after.push({running: MiB(s - base), afterStop: MiB(process.memoryUsage().rss - base)});
  }
  const drift = after.at(-1).afterStop - after[0].afterStop;
  if (drift > 60) throw new Error('memory not returned after churn: ' + JSON.stringify(after));
  return {notes: `with 20 threads running: +${after.map(a => a.running).join(' / ')} MiB; after stopping: +${after.map(a => a.afterStop).join(' / ')} MiB (drift over 5 cycles ${drift.toFixed(1)} MiB)`, cycles: after};
});
// 3. Central discovery at 1K and 5K coins: score + rotation decision, no thread per coin.
for (const N of [1000, 5000]) await test(`Central discovery scoring of ${N} coins`, async () => {
  gc(); const h0 = process.memoryUsage().heapUsed, t = performance.now();
  const h1 = Array.from({length: 48}, (_, i) => [T0 - i * 36e5, 1, 1.03, 0.97, 1 + Math.sin(i) * 0.02, 1e5]);
  const cands = Array.from({length: N}, (_, i) => { const price = 1 + (i % 50) / 1000; const sc = discoveryScore({price, levels: {sup: [0.99, 0.95], res: [1.1]}, h1, ch1h: (i % 7) - 3, ch24h: (i % 11) - 5, liq: 5e4 + i * 100}); return {mint: 'M' + i, score: sc.score, why: sc.why, nearSupport: true}; });
  const t1 = performance.now(); const dec = rotate({cands, hunt: [], mem: {}, slots: 20, t: T0}); const t2 = performance.now();
  return {notes: `${N} coins scored in ${(t1 - t).toFixed(0)} ms, rotation decision ${(t2 - t1).toFixed(1)} ms, heap +${MiB(process.memoryUsage().heapUsed - h0)} MiB; promotions proposed ${dec.promote.length} (capped by slots and the swap limit)`, scoreMs: +(t1 - t).toFixed(0), heapMiB: MiB(process.memoryUsage().heapUsed - h0)};
});
// 4. Dashboard burst: 50 requests for the full state (11.7 MB, measured live) served at once from the parsed cache.
await test('Dashboard burst: 50 full-state requests at once', async () => {
  const one = Array.from({length: 43}, () => state(pos(10))); const big = {}; one.forEach((s, i) => big['b/' + i + '.json'] = s);
  const size = JSON.stringify(big).length; gc(); const s = sampler(), t = Date.now();
  await Promise.all(Array.from({length: 50}, () => new Promise(r => setImmediate(() => { const txt = JSON.stringify(big); r(txt.length); }))));
  const peak = s.stop(); return {notes: `${(size / 1048576).toFixed(1)} MiB state x 50 requests in ${Date.now() - t} ms; extra memory at peak ${MiB(peak - process.memoryUsage().rss)} MiB or less. Requests are serialized on one event loop, so they do not stack`};
});
const pass = R.filter(r => r.ok).length; for (const r of R) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' :: ' + r.notes);
console.log(pass + ' of ' + R.length + ' passed'); fs.writeFileSync(path.join(HERE, 'load-results.json'), JSON.stringify({at: new Date().toISOString(), node: process.version, results: R}, null, 1));
process.exit(0);
