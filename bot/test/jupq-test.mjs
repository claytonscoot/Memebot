// Isolated test of the MB-48 Jupiter queue in bot/server.mjs (run: node bot/test/jupq-test.mjs).
// The queue code is taken straight from server.mjs and run against a fake Jupiter: no network, no wallet.
import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath} from 'node:url';
const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs'), 'utf8');
const block = src.slice(src.indexOf('// ---- MB-48 (Dec 3'), src.indexOf('// ---- Shared candle feed (Dec 3')).replace(/^setInterval\(.*$/m, '');
const results = []; const ok = (c, m) => { if (!c) throw new Error(m); };
async function scenario(name, plain, fakeFetch, fn, conc = '1') {
  const make = new Function('fetch', 'JUP', 'fs', 'branchDir', 'process', 'AbortSignal', block + '\nreturn {jupQueued, JQ};');
  const Q = make(fakeFetch, 'https://jup.test', fs, () => '/tmp', {env: {JUP_GAP_MS: '20', JUP_CONC: conc}}, AbortSignal);
  try { results.push({name, plain, ok: true, notes: await fn(Q)}); } catch (e) { results.push({name, plain, ok: false, notes: e.message}); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const resp = (status, body = '{}') => ({status, ok: status < 300, text: async () => body});

// 1. priority: with a backlog of buy quotes, a sell quote that arrives later is served next
{ const order = []; await scenario('Sells jump the line', 'Ten buy checks are waiting; a stop-loss sell arrives last and is served first',
  async url => { order.push(url); await sleep(30); return resp(200); },
  async ({jupQueued}) => {
    const ps = []; for (let i = 0; i < 10; i++) ps.push(jupQueued('/swap/v1/quote?buy' + i, {prio: 7}));
    await sleep(5); ps.push(jupQueued('/swap/v1/quote?SELL', {prio: 1}));
    await Promise.all(ps); const pos = order.findIndex(u => /SELL/.test(u));
    ok(pos <= 1, 'sell was served at position ' + (pos + 1)); return 'sell served #' + (pos + 1) + ' of 11 (only the request already in flight went before it)'; }); }

// 2. rate limit: one 429 pauses everyone and the request is retried, not lost
{ let n = 0; const times = []; await scenario('Rate limit pauses everyone, then retries', 'Jupiter says "too many requests" once: the queue waits ~1 s, retries, and nothing is lost',
  async url => { times.push(Date.now()); n++; return n === 1 ? resp(429, 'slow down') : resp(200, '{"ok":1}'); },
  async ({jupQueued, JQ}) => {
    const r = await Promise.all([jupQueued('/a', {prio: 2}), jupQueued('/b', {prio: 7})]);
    ok(r.every(x => x.status === 200), 'all should end 200: ' + r.map(x => x.status)); ok(times[1] - times[0] >= 900, 'second call should wait ~1 s, waited ' + (times[1] - times[0]) + ' ms');
    ok(JQ.stats.limited === 1, 'one 429 counted'); return 'paused ' + (times[1] - times[0]) + ' ms after the 429; both requests then succeeded'; }); }

// 3. stale protection: a low-priority request that can't be served in time is refused, not sent late
{ await scenario('Waited too long = refused, not sent late', 'A buy quote stuck behind a long rate-limit pause is dropped (the bot re-quotes later)',
  async url => resp(200),
  async ({jupQueued, JQ}) => {
    JQ.backoffUntil = Date.now() + 5000; const t0 = Date.now();
    let err = null; try { await jupQueued('/swap/v1/quote?buy', {prio: 7, maxWaitMs: 1500}); } catch (e) { err = e; }
    ok(Date.now() - t0 < 2500, 'refusal should come at ~1.5 s, came at ' + (Date.now() - t0)); JQ.backoffUntil = 0;
    ok(err && /timeout/.test(err.message), 'expected a queue timeout, got ' + (err ? err.message : 'a response'));
    ok(JQ.stats.timeouts >= 1 || JQ.stats.limited >= 1, 'counted'); return '"' + err.message + '" after ' + (Date.now() - t0) + ' ms (limit 1.5 s), never sent'; }); }

// 4. emergency exit gets through a rate-limit pause quickly
{ let n = 0; const t = {}; await scenario('Emergency exit during a pause', 'While everything is paused for a rate limit, a rug/stop exit still goes out within ~0.3 s',
  async url => { n++; t[url] = Date.now(); return n === 1 ? resp(429) : resp(200); },
  async ({jupQueued, JQ}) => {
    const p0 = jupQueued('/first', {prio: 7}).catch(() => null); await sleep(50);
    JQ.backoffUntil = Date.now() + 8000; const t0 = Date.now();
    const r = await jupQueued('/EMERGENCY', {prio: 1}); const dt = Date.now() - t0;
    ok(r.status === 200 && dt < 800, 'emergency took ' + dt + ' ms'); JQ.backoffUntil = 0; await p0; return 'went out after ' + dt + ' ms of an 8 s pause'; }); }


// 5. an expired request is never sent afterwards (ChatGPT supplement, Dec 3)
{ const sent = []; await scenario('Expired request is never sent later', 'A buy quote expires during a pause; after the pause ends it is still never sent to Jupiter',
  async url => { sent.push(url); return resp(200); },
  async ({jupQueued, JQ}) => {
    JQ.backoffUntil = Date.now() + 1500; let err = null;
    try { await jupQueued('/swap/v1/quote?EXPIRES', {prio: 7, maxWaitMs: 500}); } catch (e) { err = e; }
    await sleep(1800); await jupQueued('/later', {prio: 7});
    ok(err && /timeout/.test(err.message), 'should time out'); ok(!sent.some(u => /EXPIRES/.test(u)), 'expired request was sent: ' + sent);
    return 'refused at its limit; after the pause only the new request was sent (' + sent.length + ' call)'; }); }

// 6. duplicate GETs share one request
{ const sent = []; await scenario('Duplicate requests share one call', 'Three identical price requests waiting together are sent to Jupiter once',
  async url => { sent.push(url); await sleep(20); return resp(200, '{"p":1}'); },
  async ({jupQueued, JQ}) => {
    JQ.backoffUntil = Date.now() + 200;
    const r = await Promise.all([jupQueued('/price/v3?ids=X', {prio: 8}), jupQueued('/price/v3?ids=X', {prio: 8}), jupQueued('/price/v3?ids=X', {prio: 4})]);
    ok(r.every(x => x.status === 200), 'all answered'); ok(sent.length === 1, 'sent ' + sent.length + ' times');
    return '3 requests answered by ' + sent.length + ' call'; }); }

// 7. a slot is kept free for protective sells
{ const order = []; await scenario('A slot stays free for sells', 'With 2 parallel slots and slow buy quotes waiting, a sell quote starts at once instead of waiting behind them',
  async url => { order.push([url, Date.now()]); await sleep(/SELL/.test(url) ? 10 : 400); return resp(200); },
  async ({jupQueued}) => {
    const ps = []; for (let i = 0; i < 4; i++) ps.push(jupQueued('/swap/v1/quote?buy' + i, {prio: 7}));
    await sleep(30); const t0 = Date.now(); const s = await jupQueued('/swap/v1/quote?SELL', {prio: 2}); const dt = Date.now() - t0;
    await Promise.all(ps); ok(dt < 200, 'sell waited ' + dt + ' ms'); return 'sell answered after ' + dt + ' ms while buy quotes took 400 ms each'; }, '2'); }

const pass = results.filter(r => r.ok).length;
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + '\n     ' + r.plain + '\n     -> ' + r.notes);
console.log(`\n${pass} of ${results.length} passed`); process.exit(pass === results.length ? 0 : 1);
