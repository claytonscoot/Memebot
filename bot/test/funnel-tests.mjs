// node bot/test/funnel-tests.mjs  - rotation and funnel rules (owner direction Dec 3 9:17 PM CT). No network, no wallet.
import assert from 'node:assert/strict';
import {band, discoveryScore, rotate, repeatStats, onePerMint, P} from '../funnel.mjs';
let n = 0; const ok = (name, f) => { f(); n++; console.log('ok', name); };
const M = 60e3, T = 1e12;
const bar = (t, c, sw = 4) => ({t, o: c, h: c * (1 + sw / 200), l: c * (1 - sw / 200), c});
const rows = (c, k = 48, sw = 4) => Array.from({length: k}, (_, i) => bar(T - (k - i) * 3.6e6, c, sw));

ok('ticker bands match the owner list', () => {
  assert.equal(band(95).band, 'PRIME'); assert.equal(band(94).band, 'STRONG'); assert.equal(band(85).band, 'STRONG');
  assert.equal(band(84).band, 'DEVELOPING'); assert.equal(band(70).band, 'DEVELOPING'); assert.equal(band(69).band, 'WEAK');
  assert.equal(band(50).band, 'WEAK'); assert.equal(band(49).band, 'POOR'); assert.equal(band(99, true).band, 'STALE'); assert.equal(band(null).color, 'gray');
});
ok('missing data scores zero for that part, never a guess', () => {
  const d = discoveryScore({price: 1, levels: null, h1: [], ch1h: null, ch24h: null, liq: null});
  assert.equal(d.score, 0); assert.ok(d.missing.includes('chart lines') && d.missing.includes('hourly candles'));
});
ok('an ideal setup scores high, a broken support scores low', () => {
  const good = discoveryScore({price: 1.02, levels: {sup: {v: 1}, res: {v: 1.3}}, h1: rows(1), ch1h: 1, ch24h: 2, liq: 200000});
  const bad = discoveryScore({price: 0.95, levels: {sup: {v: 1}, res: {v: 1.3}}, h1: rows(1), ch1h: -6, ch24h: -20, liq: 200000});
  assert.ok(good.score >= 90, 'good ' + good.score); assert.ok(bad.score <= 30, 'bad ' + bad.score);
});
ok('chasing a spike is not rewarded', () => {
  const calm = discoveryScore({price: 1.02, levels: {sup: {v: 1}, res: {v: 1.3}}, h1: rows(1), ch1h: 1, ch24h: 2, liq: 2e5});
  const chase = discoveryScore({price: 1.02, levels: {sup: {v: 1}, res: {v: 1.3}}, h1: rows(1), ch1h: 9, ch24h: 2, liq: 2e5});
  assert.ok(chase.score < calm.score);
});
ok('one good reading under the hot score is not enough to promote (hysteresis)', () => {
  const mem = {}; const r = rotate({cands: [{mint: 'A', symbol: 'A', score: 65}], hunt: [], mem, slots: 5, t: T});
  assert.equal(r.promote.length, 0);
  const r2 = rotate({cands: [{mint: 'A', symbol: 'A', score: 65}], hunt: [], mem, slots: 5, t: T + M});
  assert.equal(r2.promote.length, 1);
});
ok('a dip below the bar resets the count', () => {
  const mem = {}; rotate({cands: [{mint: 'A', symbol: 'A', score: 65}], hunt: [], mem, slots: 5, t: T});
  rotate({cands: [{mint: 'A', symbol: 'A', score: 40}], hunt: [], mem, slots: 5, t: T + M});
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 65}], hunt: [], mem, slots: 5, t: T + 2 * M}).promote.length, 0);
});
const idleBot = (mint, score, conf = 30, extra = {}) => ({mint, name: mint, key: mint, holding: false, buying: false, conf, startedAt: T - 60 * M, score, ...extra});
ok('a full list swaps only when the newcomer is 15+ points better', () => {
  const mem = {A: {okChecks: 5}};
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 60}], hunt: [idleBot('B', 50)], mem, slots: 1, t: T}).promote.length, 0);
  const mem2 = {A: {okChecks: 5}}; const r = rotate({cands: [{mint: 'A', symbol: 'A', score: 66}], hunt: [idleBot('B', 50)], mem: mem2, slots: 1, t: T});
  assert.equal(r.promote.length, 1); assert.equal(r.demote[0].bot.mint, 'B');
});
ok('a bot holding a trade is never demoted or swapped', () => {
  const mem = {A: {okChecks: 5}, H: {lowSince: T - 120 * M}};
  const r = rotate({cands: [{mint: 'A', symbol: 'A', score: 99}], hunt: [idleBot('H', 0, 0, {holding: true})], mem, slots: 1, t: T});
  assert.equal(r.demote.length, 0); assert.equal(r.promote.length, 0);
});
ok('owner Dec 4: a hot coin (70+) gets a bot at once and replaces the weakest idle bot, stale first', () => {
  const mem = {};
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 72}], hunt: [], mem, slots: 5, t: T}).promote.length, 1);
  const mem2 = {}; const r = rotate({cands: [{mint: 'A', symbol: 'A', score: 70}], hunt: [idleBot('B', 50, 20), idleBot('S', null, 60), idleBot('H', 0, 0, {holding: true})], mem: mem2, slots: 3, t: T});
  assert.equal(r.promote.length, 1); assert.equal(r.demote[0].bot.mint, 'S');
  const mem3 = {}; const r3 = rotate({cands: [{mint: 'A', symbol: 'A', score: 70}], hunt: [idleBot('B', 50, 20), idleBot('C', 50, 45)], mem: mem3, slots: 2, t: T});
  assert.equal(r3.demote[0].bot.mint, 'B');
  const mem4 = {}; const r4 = rotate({cands: [{mint: 'A', symbol: 'A', score: 90}], hunt: [idleBot('H', 0, 0, {holding: true}), idleBot('K', 40, 75)], mem: mem4, slots: 2, t: T});
  assert.equal(r4.promote.length, 0); assert.equal(r4.demote.length, 0);
});
ok('a bot that is buying is never demoted', () => {
  const mem = {H: {lowSince: T - 120 * M}}; assert.equal(rotate({cands: [], hunt: [idleBot('H', 0, 0, {buying: true})], mem, slots: 1, t: T}).demote.length, 0);
});
ok('a new bot keeps its slot for 30 min', () => {
  const mem = {A: {okChecks: 5}, B: {lowSince: T - 120 * M}};
  const r = rotate({cands: [{mint: 'A', symbol: 'A', score: 99}], hunt: [idleBot('B', 0, 0, {startedAt: T - 10 * M})], mem, slots: 1, t: T});
  assert.equal(r.demote.length, 0); assert.equal(r.promote.length, 0);
});
ok('weak for 30 min with buy confidence under 60 frees the slot', () => {
  const mem = {B: {lowSince: T - 31 * M}}; const r = rotate({cands: [], hunt: [idleBot('B', 20, 40)], mem, slots: 1, t: T});
  assert.equal(r.demote.length, 1);
});
ok('a bot near a buy (confidence 60+) is not demoted', () => {
  const mem = {B: {lowSince: T - 90 * M}}; assert.equal(rotate({cands: [], hunt: [idleBot('B', 20, 65)], mem, slots: 1, t: T}).demote.length, 0);
});
ok('a demoted coin waits 30 min before coming back, unless it scores 75+', () => {
  const mem = {A: {okChecks: 5, demotedAt: T - 10 * M}};
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 69}], hunt: [], mem, slots: 3, t: T}).promote.length, 0);
  const mem2 = {A: {okChecks: 5, hiChecks: 2, demotedAt: T - 10 * M}};
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 80}], hunt: [], mem: mem2, slots: 3, t: T}).promote.length, 1);
});
ok('churn fix: the 75+ override needs 10 min since demotion and 3 checks at 75+ in a row', () => {
  const m1 = {A: {okChecks: 5, hiChecks: 9, demotedAt: T - 4 * M}};
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 90}], hunt: [], mem: m1, slots: 3, t: T}).promote.length, 0, 'too soon');
  const m2 = {A: {okChecks: 5, hiChecks: 0, demotedAt: T - 12 * M}};
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 90}], hunt: [], mem: m2, slots: 3, t: T}).promote.length, 1, 'owner Dec 4: a hot coin comes back at once after the 10-min wait');
  const m3 = {A: {okChecks: 5, hiChecks: 1, demotedAt: T - 12 * M}};
  assert.equal(rotate({cands: [{mint: 'A', symbol: 'A', score: 60}], hunt: [], mem: m3, slots: 3, t: T}).promote.length, 0, 'score fell under 75 resets');
  assert.equal(m3.A.hiChecks, 0);
});
ok('at most 3 swaps a minute', () => {
  const cands = 'ABCDE'.split('').map(m => ({mint: m, symbol: m, score: 90})), mem = Object.fromEntries('ABCDE'.split('').map(m => [m, {okChecks: 5}]));
  const hunt = 'VWXYZ'.split('').map(m => idleBot(m, 40));
  assert.equal(rotate({cands, hunt, mem, slots: 5, t: T}).promote.length, P.swapsPerMin);
});
ok('repeat stats: re-buys within 1 h and campaigns', () => {
  const tr = (at, held, entry, cost, out) => ({coin: 'X', at, held, entry, cost, out, pnl: out - cost});
  const r = repeatStats([tr(T, 10 * M, 1, 10, 10.5), tr(T + 20 * M, 5 * M, 1.1, 10, 9.6), tr(T + 5 * 3.6e6, 10 * M, 1.2, 10, 10.2)]).X;
  assert.equal(r.positions, 3); assert.equal(r.reentries, 1); assert.equal(r.campaigns, 2); assert.equal(r.winRate, 67);
  assert.equal(r.net, 0.3);
});
ok('one bot per coin: owner beats screener beats rotating', () => {
  const r = onePerMint([{id: 'pqc', mint: 'X'}, {id: 'auto-pqc', mint: 'X'}, {id: 'bounce-pqc', mint: 'X'}, {id: 'bounce-z', mint: 'Z'}]);
  assert.deepEqual(r.dropped.sort(), ['auto-pqc', 'bounce-pqc']); assert.equal(r.keep.length, 2);
});
ok('one bot per coin: the bot HOLDING the trade keeps the coin', () => {
  const r = onePerMint([{id: 'pqc', mint: 'X'}, {id: 'bounce-pqc', mint: 'X', holding: true}]);
  assert.deepEqual(r.dropped, ['pqc']);
});
ok('one bot per coin: two holders both keep running and are reported', () => {
  const r = onePerMint([{id: 'pqc', mint: 'X', holding: true}, {id: 'bounce-pqc', mint: 'X', holding: true}]);
  assert.equal(r.dropped.length, 0); assert.equal(r.conflicts.length, 1);
});
console.log(n + ' funnel tests passed');
