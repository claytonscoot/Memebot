// Job 1c tests: the $10 Jupiter limit take-profit. Run: node bot/test/ltp-tests.mjs
// Part 1: the sizing rule and the Jupiter client against a fake Jupiter (no network, nothing signed).
// Part 2: the real engine (bot/steady.mjs) in LIVE mode on the fake chain + fake Jupiter (bot/test/mock-live.mjs).
process.env.STEPADD ??= 'off'; // these scenarios predate step adds (stepadd-tests.mjs covers them)
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {ltpPlan, ltpClient, ltpRead, base58} from '../ltp.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), BOT = path.join(HERE, '..', 'steady.mjs');
const results = [];
async function test(name, fn) { try { results.push({name, ok: true, notes: await fn()}); } catch (e) { results.push({name, ok: false, notes: e.message}); } }
const ok = (c, m) => { if (!c) throw new Error(m); };

// ---------- part 1 ----------
await test('Sizing: $20 buy -> $10.30 of coins at +15%', () => {
  const p = ltpPlan({cost: 20, entry: 0.002, qtyRaw: 10000n * 10n ** 6n, dec: 6});
  ok(p && !p.whole && Math.abs(p.usdAtEntry - 10.3) < 0.001 && Math.abs(p.trigger - 0.0023) < 1e-12, JSON.stringify(p, (k, v) => typeof v === 'bigint' ? v.toString() : v));
  return 'order ' + p.usdAtEntry.toFixed(2) + ' USD, trigger ' + p.trigger;
});
await test('Sizing: $10.40 buy -> whole position (order would be 99%)', () => { const p = ltpPlan({cost: 10.4, entry: 1, qtyRaw: 10_400_000n, dec: 6}); ok(p.whole && p.raw === 10_400_000n, 'not whole'); return 'whole position'; });
await test('Sizing: $9.99 buy -> no order (normal exit plan)', () => { ok(ltpPlan({cost: 9.99, entry: 1, qtyRaw: 9_990_000n, dec: 6}) === null, 'should skip'); return 'skipped'; });
await test('Sizing: $10.00 buy -> whole position (Jupiter may refuse under $10; then normal plan)', () => { const p = ltpPlan({cost: 10, entry: 1, qtyRaw: 9_950_000n, dec: 6}); ok(p.whole, 'not whole'); return 'whole, ' + p.usdAtEntry.toFixed(2) + ' USD'; });

function fakeJup(opts = {}) {
  const log = [], st = {n: 0, fail401: opts.fail401 || 0, fail429: opts.fail429 || 0};
  const jr = (code, j) => ({ok: code < 300, status: code, text: async () => JSON.stringify(j)});
  const f = async (url, {method = 'GET', headers = {}, body} = {}) => {
    const u = new URL(url), p = u.pathname.replace('/trigger/v2', ''), b = body ? JSON.parse(body) : null;
    log.push({method, p, auth: headers.authorization || null, key: headers['x-api-key'], b});
    if (st.fail429 > 0) { st.fail429--; return jr(429, {error: 'slow down'}); }
    if (p === '/auth/challenge') return jr(200, {challenge: 'Sign in to Jupiter ' + (++st.n)});
    if (p === '/auth/verify') return jr(200, {accessToken: 'acc' + st.n, refreshToken: 'ref' + st.n, expiresAt: Date.now() + 15 * 60e3});
    if (p === '/auth/refresh') return jr(200, {accessToken: 'accR', refreshToken: 'refR', expiresAt: Date.now() + 15 * 60e3});
    if (st.fail401 > 0) { st.fail401--; return jr(401, {error: 'expired'}); }
    if (p === '/vault') return opts.noVault ? jr(404, {error: 'no vault'}) : jr(200, {vault: 'V'});
    if (p === '/vault/register') return jr(200, {vault: 'V'});
    if (p === '/deposit/craft') return b.amount === '1' ? jr(400, {error: 'Order must be at least 10 USD'}) : jr(200, {transaction: 'VU5TSUdORUQ=', requestId: 'dep1', amount: opts.badAmount || b.amount});
    if (p === '/orders/price') return opts.createFail ? jr(opts.createFail, {error: 'boom'}) : jr(200, {id: 'ord1', txSignature: 'sig1', depositConfirmed: true});
    if (p === '/orders/history') return jr(200, {orders: [{id: 'ord1', orderState: 'open', initialInputAmount: '5000', remainingInputAmount: '3000', outputAmount: '777'}]});
    if (p === '/orders/price/cancel/ord1') return jr(200, {transaction: 'Q0FOQ0VM', requestId: 'can1'});
    if (p === '/orders/price/confirm-cancel/ord1') return jr(200, {id: 'ord1', txSignature: 'csig'});
    return jr(404, {error: 'no route'});
  };
  const signed = [];
  const cl = ltpClient({apiKey: 'KEY', wallet: 'Wallet111', fetch: f, sleep: async () => {}, signMessage: async u8 => { signed.push(new TextDecoder().decode(u8)); return new Uint8Array(64).fill(7); }, signTx: async b => { signed.push('tx:' + b); return 'S_' + b; }});
  return {cl, log, signed};
}
await test('Client: sign-in, vault, deposit, create (request shapes match the Jupiter docs)', async () => {
  const {cl, log, signed} = fakeJup({noVault: true});
  const r = await cl.place({mint: 'Mint1', raw: 12345n, triggerUsd: 0.0023});
  ok(r.id === 'ord1' && r.sig === 'sig1', 'bad result');
  const paths = log.map(x => x.method + ' ' + x.p).join(', ');
  ok(paths === 'POST /auth/challenge, POST /auth/verify, GET /vault, GET /vault/register, POST /deposit/craft, POST /orders/price', 'order of calls: ' + paths);
  ok(log.every(x => x.key === 'KEY'), 'api key missing');
  const v = log[1].b; ok(v.walletPubkey === 'Wallet111' && v.type === 'message' && v.authMode === 'access_refresh' && v.signature === base58(new Uint8Array(64).fill(7)), 'verify body ' + JSON.stringify(v));
  ok(signed[0] === 'Sign in to Jupiter 1', 'challenge text not what was signed');
  const d = log[4].b; ok(d.inputMint === 'Mint1' && d.outputMint === 'So11111111111111111111111111111111111111112' && d.amount === '12345' && d.orderType === 'price' && d.orderSubType === 'single' && log[4].auth === 'Bearer acc1', 'deposit body ' + JSON.stringify(d));
  const c = log[5].b; ok(c.orderType === 'single' && c.depositRequestId === 'dep1' && c.depositSignedTx === 'S_VU5TSUdORUQ=' && c.triggerMint === 'Mint1' && c.triggerCondition === 'above' && c.triggerPriceUsd === 0.0023 && c.inputAmount === '12345' && c.expiresAt > Date.now() + 29 * 864e5, 'create body ' + JSON.stringify(c));
  return paths;
});
await test('Client: an expired sign-in (401) refreshes once and retries', async () => {
  const {cl, log} = fakeJup({fail401: 1});
  const o = await cl.find('Mint1', 'ord1'); ok(o?.id === 'ord1', 'no order');
  ok(log.some(x => x.p === '/auth/refresh'), 'no refresh'); ok(log.at(-1).auth === 'Bearer accR', 'retry not with new token');
  return log.map(x => x.p).join(' > ');
});
await test('Client: "too many requests" (429) backs off and retries', async () => { const {cl, log} = fakeJup({fail429: 2}); const o = await cl.find('Mint1', 'ord1'); ok(o, 'no order'); return log.length + ' calls'; });
await test('Client: deposit amount mismatch is never signed', async () => { const {cl, signed} = fakeJup({badAmount: '999'}); let e = null; try { await cl.place({mint: 'M', raw: 5n, triggerUsd: 1}); } catch (x) { e = x; } ok(e && /differs/.test(e.message) && !signed.some(s => s.startsWith('tx:')), 'signed anyway'); return e.message; });
await test('Client: create refused (400) = not sent; server error (502) = maybe sent', async () => {
  let e1 = null; try { await fakeJup({createFail: 400}).cl.place({mint: 'M', raw: 5n, triggerUsd: 1}); } catch (x) { e1 = x; }
  let e2 = null; try { await fakeJup({createFail: 502}).cl.place({mint: 'M', raw: 5n, triggerUsd: 1}); } catch (x) { e2 = x; }
  ok(e1 && !e1.sent && e2 && e2.sent, 'sent flags wrong ' + (e1 && e1.sent) + '/' + (e2 && e2.sent)); return '400 not sent, 502 treated as maybe sent';
});
await test('Client: cancel = build, sign, confirm', async () => { const {cl, log, signed} = fakeJup(); const r = await cl.cancel('ord1'); ok(r.sig === 'csig' && signed.includes('tx:Q0FOQ0VM') && log.at(-1).b.signedTransaction === 'S_Q0FOQ0VM' && log.at(-1).b.cancelRequestId === 'can1', 'cancel flow'); return 'ok'; });
await test('Order reading: part fill, fill, expired with coins left', () => {
  const a = ltpRead({orderState: 'open', initialInputAmount: '5000', remainingInputAmount: '3000', outputAmount: '777'});
  const b = ltpRead({orderState: 'filled', initialInputAmount: '5000', remainingInputAmount: '0', inputUsed: '5000', outputAmount: '999'});
  const c = ltpRead({orderState: 'expired', initialInputAmount: '5000', remainingInputAmount: '5000', outputAmount: '0'});
  ok(a.open && a.usedRaw === 2000n && a.outRaw === 777n && b.filled && b.usedRaw === 5000n && !c.open && c.needsWithdraw, 'reads wrong'); return 'ok';
});

// ---------- part 2: the engine ----------
const T0 = Date.parse('2026-12-03T12:00:00Z');
const baseCfg = {coinName: 'TST', contract: 'TestMint1111111111111111111111111111111111', pool: '', budget: 25, buySize: 10, dipFromHighPct: 15,
  takeProfitPct: 20, stopLossPct: 15, waitAfterSellMin: 0, rearmPct: 0, maxHoldHours: 0, maxSlippagePct: 2, maxPriceImpactPct: 3,
  dailyLossLimit: 25, totalLossLimit: 25, maxBuysPerDay: 0, minLiquidity: 40000, solReserve: 0.02, rugGuard: true, maxTop10Pct: 40, withdrawTo: ''};
const order = (extra = {}) => ({v: 'ltp-v1-2026-12-04', state: 'open', id: 'OA', raw: '10300000', dec: 6, trigger: 1.15, whole: false, usedRaw: '0', outRaw: '0', at: T0 - 20 * 60e3, ...extra});
const pos = (extra = {}) => ({cost: 20, qty: 20, entry: 1, peak: 1, low: 1, last: 1, at: T0 - 20 * 60e3, sig: 'BuySig', capIn: 20, outSoFar: 0, parts: [], addLog: [], adds: 0, rules: 2, stopFloor: 0.9, rulesVersion: 'test',
  ctx: {conf: 81, rules: 'test'}, thesis: {cls: 'intraday', entryConf: 81, tf: {scalp: 60, intraday: 60, day: 60, swing: 60}, stopDistancePct: 10}, ltp: order(), ltpTried: true, ...extra});
const state = p => ({mode: 'live', coin: 'TST', mint: baseCfg.contract, cash: 100, pos: p, closed: [], positions: [], hist: [], curve: [], day: {key: '2026-12-03', pnl: 0, buys: 0},
  totalPnl: 0, fees: 0, slip: 0, lastLossAt: 0, log: [], started: T0, runs: 0, tick: 0, adoptAt: T0 + 864e5 * 30, readyNext: T0 + 864e5 * 30});
const chain = (ltp = {}) => ({tok: 9.7, sol: 1, txs: {}, sends: [], buyMode: 'ok', sellMode: 'ok', ltp: {orders: {OA: {id: 'OA', raw: 10300000, used: 0, out: 0, state: 'open', trigger: 1.15}}, ...ltp}});
function run(name, st, ch, prices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbltp-' + name + '-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(baseCfg)); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({startAt: T0, prices})); fs.writeFileSync(path.join(dir, 'chain.json'), JSON.stringify(ch));
  const env = {...process.env}; for (const k of Object.keys(env)) if (/LIVE|PRIVATE|KEY|SECRET|HELIUS|RPC|STATE_ROOT|FEED|KV_/i.test(k)) delete env[k];
  Object.assign(env, {MOCK_MARKET: pathToFileURL(path.join(HERE, 'mock-market.mjs')).href, MOCK_SCRIPT: path.join(dir, 'script.json'), CONFIG_FILE: path.join(dir, 'cfg.json'),
    MOCK_LIVE: pathToFileURL(path.join(HERE, 'mock-live.mjs')).href, MOCK_CHAIN: path.join(dir, 'chain.json'), RUN_SECONDS: String(30 * 86400), TICK_MS: '0'});
  const r = spawnSync('node', [BOT, path.join(dir, 'state.json')], {env, encoding: 'utf8', timeout: 120e3});
  if (r.status !== 0) throw new Error('engine exited ' + r.status + ': ' + (r.stderr || r.stdout).slice(-600));
  return {S: JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), C: JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8')), out: r.stdout};
}
const kinds = C => C.sends.map(s => s.kind).join(',');
await test('Engine: price reaches +15% -> the order fills and is booked; no third-off market sale', () => {
  const {S, C} = run('fill', state(pos()), chain(), [1, 1.05, 1.1, 1.13, 1.16, 1.17, 1.17, 1.16, 1.17, 1.16]);
  const f = S.closed.find(c => /Limit take-profit filled/.test(c.why));
  ok(f && f.partial && Math.abs(f.cost - 10.3) < 0.01 && f.out > 11.8, 'fill not booked: ' + JSON.stringify(S.closed.map(c => [c.why, c.cost, c.out])));
  ok(!C.sends.some(s => s.kind === 'sell'), 'a market sale happened: ' + kinds(C));
  ok(S.pos && Math.abs(S.pos.qty - 9.7) < 1e-6 && S.pos.half && !S.pos.ltp && S.pos.ltpDone, 'position after fill wrong: ' + JSON.stringify(S.pos && {q: S.pos.qty, h: S.pos.half, l: !!S.pos.ltp}));
  return 'booked ' + f.cost.toFixed(2) + ' cost -> ' + f.out.toFixed(2) + ' out; 9.7 coins ride on';
});
await test('Engine: stop hit -> order cancelled FIRST, then one market sale of everything', () => {
  const {S, C} = run('stop', state(pos()), chain(), [1, 0.98, 0.95, 0.92, 0.89, 0.88, 0.87]);
  ok(kinds(C) === 'ltp_cancel,sell', 'order of actions: ' + kinds(C));
  const s = C.sends.find(x => x.kind === 'sell'); ok(Math.abs(s.qty - 20) < 1e-6, 'sold ' + s.qty + ' not 20');
  ok(!S.pos && S.closed[0] && !S.closed[0].partial && Math.abs(S.closed[0].cost - 20) < 0.01, 'not closed as one sale: ' + JSON.stringify(S.closed[0]));
  return 'cancel, then sold 20 coins at the stop';
});
await test('Engine: cancel refused 4 times -> wallet part sold now, rest sold after the cancel goes through', () => {
  const {S, C, out} = run('stuck', state(pos()), chain({cancelFail: 4}), [1, 0.95, 0.89, 0.88, 0.87, 0.86, 0.86, 0.85, 0.85, 0.85, 0.85]);
  const sells = C.sends.filter(x => x.kind === 'sell');
  ok(kinds(C) === 'sell,ltp_cancel,sell', 'order of actions: ' + kinds(C) + '\n' + out.split('\n').filter(l => /limit|Limit|SOLD|ALERT/.test(l)).join('\n'));
  ok(Math.abs(sells[0].qty - 9.7) < 1e-6 && Math.abs(sells[1].qty - 10.3) < 1e-6, 'amounts ' + sells.map(x => x.qty));
  ok(!S.pos && S.positions.length && Math.abs(S.positions.at(-1).capIn - 20) < 0.01, 'whole trade not closed properly');
  return 'sold 9.7 now, cancel retried, then 10.3 sold; whole trade ' + S.positions.at(-1).pnl?.toFixed(2);
});
await test('Engine: restart during placement -> finds the order on Jupiter and keeps it', () => {
  const {S, C} = run('adopt', state(pos({ltp: order({state: 'placing', id: undefined})})), chain(), [1, 1.01, 1.0, 1.02, 1.01, 1.0, 1.01, 1.0]);
  ok(S.pos?.ltp?.id === 'OA' && S.pos.ltp.state === 'open' && C.sends.length === 0, 'not adopted: ' + JSON.stringify(S.pos?.ltp));
  return 'order OA adopted, nothing sent';
});
await test('Engine: restart during placement, no order on Jupiter, coins all in wallet -> normal plan', () => {
  const ch = chain(); ch.ltp.orders = {}; ch.tok = 20;
  const {S} = run('noorder', state(pos({ltp: order({state: 'placing', id: undefined})})), ch, [1, 1.01, 1.0, 1.02, 1.01, 1.0, 1.01, 1.0]);
  ok(S.pos && !S.pos.ltp, 'ltp still set: ' + JSON.stringify(S.pos?.ltp)); return 'cleared';
});

await test('Engine: placement after a $20 buy -> $10.30 of coins in the order at entry +15%', () => {
  const ch = chain(); ch.ltp.orders = {}; ch.tok = 20;
  const {S, C} = run('place', state(pos({ltp: undefined, ltpTried: false, testPlace: true})), ch, [1, 1.01, 1.0, 1.02, 1.01]);
  const pl = C.sends.find(x => x.kind === 'ltp_place');
  ok(pl && pl.raw === 10300000 && Math.abs(pl.trigger - 1.15) < 1e-9 && S.pos?.ltp?.state === 'open' && Math.abs(C.tok - 9.7) < 1e-6, 'placement: ' + JSON.stringify({pl, ltp: S.pos?.ltp, tok: C.tok}));
  return '10.3 coins at 1.15, 9.7 stay in the wallet';
});
await test('Engine: Jupiter refuses the order -> normal exit plan (third off at tp1 still works)', () => {
  const ch = chain({placeFail: 'Order must be at least 10 USD'}); ch.ltp.orders = {}; ch.tok = 20;
  const {S, C} = run('refuse', state(pos({ltp: undefined, ltpTried: false, testPlace: true})), ch, [1, 1.05, 1.1, 1.16, 1.2, 1.18]);
  ok(!S.pos?.ltp && S.pos?.ltpFail && C.sends.some(x => x.kind === 'sell' && Math.abs(x.frac - 1 / 3) < 1e-9), 'fallback: ' + JSON.stringify({f: S.pos?.ltpFail, s: C.sends}));
  return 'refused -> third sold at tp1 as before';
});
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' | ' + r.notes : ''));
const bad = results.filter(r => !r.ok).length; console.log(results.length - bad + '/' + results.length + ' passed'); process.exit(bad ? 1 : 0);
