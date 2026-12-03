// Isolated test of the shared candle feed in bot/server.mjs (run: node bot/test/candle-feed-test.mjs). Fake GeckoTerminal.
import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath} from 'node:url';
const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs'), 'utf8');
const block = src.slice(src.indexOf('// ---- Shared candle feed (Dec 3'), src.indexOf('// ---- shared price feed ----'));
const calls = []; let limit = 0;
const fakeFetch = async url => { calls.push(url); if (limit-- > 0) return {status: 429, ok: false};
  const body = /pools\?page/.test(url) ? {data: [{attributes: {address: 'POOL' + url.split('/tokens/')[1].slice(0, 4)}}]} : {data: {attributes: {ohlcv_list: Array.from({length: 30}, (_, i) => [1796299000 - i * 3600, 1, 1.1, 0.9, 1, 100])}}};
  return {status: 200, ok: true, json: async () => body}; };
const F = new Function('fetch', 'fs', 'branchDir', 'exitBusy', 'AbortSignal', 'setInterval', block + '\nreturn {CF, cfWant, cfTick, cfAnswer, CF_STATS, get backoff() { return cfBackoffMs; }};')(fakeFetch, fs, () => '/tmp', () => false, AbortSignal, () => 0); // timers off: the test drives each step
const A = 'So11111111111111111111111111111111111111112'.replace('So11', 'AAAA'), B = 'BBBB111111111111111111111111111111111111112';
const results = []; const ok = (c, m) => { if (!c) throw new Error(m); };
async function t(name, fn) { try { results.push([name, true, await fn()]); } catch (e) { results.push([name, false, e.message]); } }
await t('Open position is downloaded first', async () => {
  F.cfWant(B, null, 7); F.cfWant(A, null, 1); await F.cfTick();
  ok(calls[0].includes(A), 'first download should be the held coin'); return 'first request was for the held coin';
});
await t('Missing data is reported as missing, not zero', async () => {
  const a = F.cfAnswer(B); ok(a.h1 === null && a.d1 === null, 'should be null'); return 'h1/d1 = null until downloaded';
});
await t('Each chart downloaded once, then served from cache', async () => {
  for (let i = 0; i < 12; i++) await F.cfTick(); const n = calls.length;
  for (let i = 0; i < 5; i++) { F.cfWant(A, null, 1); F.cfWant(B, null, 7); await F.cfTick(); }
  ok(calls.length === n, 'no new downloads expected, got ' + (calls.length - n)); const a = F.cfAnswer(A);
  ok(a.h1.n === 30 && a.d1.n === 30 && a.pool, 'cached rows'); return n + ' downloads for 2 coins (pool + hourly + daily each), repeat asks served from cache';
});
await t('A 429 backs off instead of hammering', async () => {
  F.CF[A].h1.at = 0; limit = 1; const n = calls.length; await F.cfTick(); await F.cfTick(); await F.cfTick();
  ok(calls.length === n + 1 && F.backoff >= 30e3, 'expected one call then a pause'); return 'paused ' + F.backoff / 1000 + ' s after "too many requests"';
});
for (const [n, p, x] of results) console.log((p ? 'PASS ' : 'FAIL ') + n + ' -> ' + x);
const pass = results.filter(r => r[1]).length; console.log(`\n${pass} of ${results.length} passed`); process.exit(pass === results.length ? 0 : 1);
