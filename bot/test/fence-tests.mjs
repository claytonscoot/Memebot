// Ownership fencing tests (MB-50 follow-up #17-18). Run: node bot/test/fence-tests.mjs
import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import {fileURLToPath} from 'node:url';
import {fenceCheck, fenceProblem, claim, applyClaims} from '../fence.mjs'; import {onePerMint} from '../funnel.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), R = [];
const test = async (n, f) => { try { R.push({name: n, ok: true, notes: (await f()) || ''}); } catch (e) { R.push({name: n, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const bots = new Map([['pqc', {proc: {}, gen: 'g2'}], ['bounce-pqc', {proc: {}, gen: 'g9'}], ['old', {proc: null, gen: 'g1'}]]);
const owners = new Map([['MINT', 'pqc']]);
await test('current generation of the owner may trade', () => ok(fenceCheck(bots, owners, 'pqc', 'g2', 'MINT') === null, 'refused'));
await test('stale generation (an older copy of the same bot) is refused', () => ok(/stale generation/.test(fenceCheck(bots, owners, 'pqc', 'g1', 'MINT')), 'allowed'));
await test('a bot that is not the coin owner is refused', () => ok(/owns this coin/.test(fenceCheck(bots, owners, 'bounce-pqc', 'g9', 'MINT')), 'allowed'));
await test('a stopped bot is refused', () => ok(/no longer running/.test(fenceCheck(bots, owners, 'old', 'g1', 'X')), 'allowed'));
await test('two bots holding the same coin: exactly one seller', () => {
  const r = onePerMint([{id: 'pqc', mint: 'MINT', holding: true}, {id: 'bounce-pqc', mint: 'MINT', holding: true}]);
  const own = new Map(); for (const x of r.keep) if (!own.has(x.mint)) own.set(x.mint, x.id); for (const c of r.conflicts) own.set(c.mint, c.ids[0]);
  const a = fenceCheck(bots, own, 'pqc', 'g2', 'MINT'), b = fenceCheck(bots, own, 'bounce-pqc', 'g9', 'MINT');
  ok((a === null) !== (b === null), 'expected exactly one allowed: ' + a + ' / ' + b); ok(r.keep.length === 2, 'a holder was stopped (its trade would lose protection)');
  return 'both keep running (protection kept), only ' + (a === null ? 'pqc' : 'bounce-pqc') + ' may send; it sells the real wallet balance';
});
// bot side, against a real local HTTP endpoint
const srv = http.createServer((q, s) => { const u = new URL(q.url, 'http://x'); const why = u.searchParams.get('gen') === 'good' ? null : 'stale generation'; s.end(JSON.stringify({ok: !why, why})); });
await new Promise(r => srv.listen(0, r)); const url = `http://127.0.0.1:${srv.address().port}/own`;
await test('bot: allowed when the server says so', async () => ok(await fenceProblem('buy', {url, id: 'a', gen: 'good', mint: 'M'}) === null, 'refused'));
await test('bot: a SELL is refused when the server clearly says another copy owns it', async () => ok(/stale/.test(await fenceProblem('sell', {url, id: 'a', gen: 'bad', mint: 'M'})), 'allowed'));
srv.close();
await test('bot: server unreachable: BUY waits (fail closed), SELL goes ahead (fail open, protection first)', async () => {
  const dead = 'http://127.0.0.1:9/own';
  ok(await fenceProblem('buy', {url: dead, mint: 'M', timeoutMs: 300}) !== null, 'buy allowed with no answer'); ok(await fenceProblem('sell', {url: dead, mint: 'M', timeoutMs: 300}) === null, 'sell blocked with no answer'); });
// ---- through submission (pool v2, ChatGPT 11:20 PM #19). The bot's order: quote -> build -> checks -> simulate -> sign ->
// lease check -> ownership check (= claim) -> pendingTx saved -> send -> confirm. Each case moves ownership at one point.
const setOwn = (list, claims, bs, t) => { const o = new Map(); for (const x of onePerMint(list).keep) if (!o.has(x.mint)) o.set(x.mint, x.id); applyClaims(o, claims, bs, t); return o; };
await test('ownership moves during quote or swap build: caught by the check after signing, nothing sent', () => {
  const bs = new Map([['a', {proc: {}, gen: 'ga'}], ['b', {proc: {}, gen: 'gb'}]]);
  const own = setOwn([{id: 'b', mint: 'M', holding: true}, {id: 'a', mint: 'M'}], new Map(), bs, 0); // moved to b while a was quoting/building
  ok(/owns this coin/.test(fenceCheck(bs, own, 'a', 'ga', 'M')), 'a could still send'); });
await test('ownership change right after a positive check (signed, not yet submitted): held by the claim', () => {
  const bs = new Map([['a', {proc: {}, gen: 'ga'}], ['b', {proc: {}, gen: 'gb'}]]), C = new Map();
  ok(fenceCheck(bs, new Map([['M', 'a']]), 'a', 'ga', 'M') === null, 'first check'); claim(C, 'M', 'a', 'ga', 1000);
  const own = setOwn([{id: 'b', mint: 'M'}, {id: 'a', mint: 'M'}], C, bs, 2000); // a recompute that would hand M to b
  ok(own.get('M') === 'a' && /owns this coin/.test(fenceCheck(bs, own, 'b', 'gb', 'M')), 'ownership moved during the send'); return 'b is refused until a\'s send is resolved'; });
await test('unresolved confirmation: the bot with pendingTx counts as holding, so it keeps ownership after the claim expires', () => {
  const bs = new Map([['a', {proc: {}, gen: 'ga'}], ['bounce-b', {proc: {}, gen: 'gb'}]]);
  const own = setOwn([{id: 'a', mint: 'M', holding: true /* pendingTx */}, {id: 'bounce-b', mint: 'M'}], new Map(), bs, 10 * 60e3);
  ok(own.get('M') === 'a', 'moved during an unresolved transaction'); });
await test('claim from a stale generation or a stopped bot is ignored (cannot pin ownership)', () => {
  const bs = new Map([['a', {proc: {}, gen: 'ga2'}], ['b', {proc: {}, gen: 'gb'}]]), C = new Map(); claim(C, 'M', 'a', 'ga1', 0);
  const own = setOwn([{id: 'b', mint: 'M'}], C, bs, 1000); ok(own.get('M') === 'b' && !C.has('M'), 'stale claim kept'); });
await test('restart during a transfer: the new copy has a new generation; the old copy is refused; claims expire', () => {
  const bs = new Map([['a', {proc: {}, gen: 'new'}]]), C = new Map(); claim(C, 'M', 'a', 'old', 0);
  ok(/stale generation/.test(fenceCheck(bs, new Map([['M', 'a']]), 'a', 'old', 'M')), 'old copy allowed');
  applyClaims(new Map(), C, bs, 1); ok(!C.has('M'), 'old claim survived the restart'); return 'the new copy resolves any saved pendingTx by its signature before sending anything'; });
const pass = R.filter(r => r.ok).length; for (const r of R) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' :: ' + r.notes : ''));
console.log(pass + ' of ' + R.length + ' passed'); fs.writeFileSync(path.join(HERE, 'fence-results.json'), JSON.stringify({at: new Date().toISOString(), results: R}, null, 1));
