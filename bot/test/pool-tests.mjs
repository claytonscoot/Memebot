// Shared idle-watch pool tests (pool-v1). Run: node bot/test/pool-tests.mjs
import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath} from 'node:url';
import {decide, wakeWhy, recall, P} from '../pool.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), R = [], M = 60e3, T = 1e12;
const test = (n, f) => { try { R.push({name: n, ok: true, notes: f() || ''}); } catch (e) { R.push({name: n, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const bot = (key, x = {}) => ({key, holding: false, buying: false, pending: false, conf: 30, lowSince: T - 20 * M, startedAt: T - 60 * M, sig: {score: 20, supportPts: 0, ch1h: -1, ch24h: -2}, ...x});
test('weak idle bot is parked', () => { const d = decide({hunt: [bot('a')], parked: {}, t: T}); ok(d.park.length === 1, 'not parked'); return d.park[0].why; });
test('never parks a bot holding, buying or with a transaction open', () => {
  const d = decide({hunt: [bot('a', {holding: true}), bot('b', {buying: true}), bot('c', {pending: true})], parked: {}, t: T}); ok(d.park.length === 0, 'parked: ' + d.park.map(x => x.key)); });
test('does not park at 50+ confidence or before 10 min low', () => {
  const d = decide({hunt: [bot('a', {conf: 55}), bot('b', {lowSince: T - 5 * M}), bot('c', {startedAt: T - 3 * M}), bot('d', {conf: null})], parked: {}, t: T}); ok(d.park.length === 0, 'parked ' + d.park.map(x => x.key)); });
test('parks sooner (5 min) under memory pressure', () => { ok(decide({hunt: [bot('a', {lowSince: T - 6 * M})], parked: {}, t: T, level: 1}).park.length === 1, 'not parked at level 1'); });
test('keeps the thread when there is a setup sign (momentum, not near support)', () => {
  ok(decide({hunt: [bot('a', {sig: {score: 20, supportPts: 0, ch1h: 4.5}})], parked: {}, t: T}).park.length === 0, 'parked despite momentum'); });
test('wake signals: score, support, momentum, daily strength', () => {
  ok(wakeWhy({score: 52}) && wakeWhy({score: 41, supportPts: 10}) && wakeWhy({score: 10, ch1h: 3.2}) && wakeWhy({score: 10, ch24h: 9}), 'missing a wake'); ok(!wakeWhy({score: 30, supportPts: 0, ch1h: 1, ch24h: 2}), 'woke without signal');
  return 'breakouts and daily strength wake a coin even far from support'; });
test('wakes at most 3 per check, best first, and only with free slots', () => {
  const parked = Object.fromEntries('abcde'.split('').map((k, i) => [k, {since: T - 60 * M, sig: {score: 50 + i}}]));
  const d = decide({hunt: [], parked, t: T, lastProbeAt: T}); ok(d.wake.length === 3 && d.wake[0].key === 'e', JSON.stringify(d.wake));
  ok(decide({hunt: [], parked, t: T, lastProbeAt: T, freeSlots: 1}).wake.length === 1, 'slot limit ignored');
  ok(decide({hunt: [], parked, t: T, level: 2}).wake.length === 0, 'woke at level 2'); });
test('recall probe: oldest parked coin is woken every 30 min with no signal', () => {
  const parked = {a: {since: T - 90 * M, sig: {score: 10}}, b: {since: T - 40 * M, sig: {score: 10}}};
  const d = decide({hunt: [], parked, t: T, lastProbeAt: T - 31 * M}); ok(d.wake.length === 1 && d.wake[0].key === 'a' && d.wake[0].probe, JSON.stringify(d.wake));
  ok(decide({hunt: [], parked, t: T, lastProbeAt: T - 10 * M}).wake.length === 0, 'probe too often'); });
test('a probing bot is not parked again before its probe ends', () => { ok(decide({hunt: [bot('a', {probeUntil: T + M})], parked: {}, t: T}).park.length === 0, 'parked during probe'); });
test('recall counts probes that reached 70+ as misses', () => { const r = recall([{done: true, maxConf: 72}, {done: true, maxConf: 40}, {done: false, maxConf: 90}]); ok(r.probes === 2 && r.missed === 1, JSON.stringify(r)); });
const pass = R.filter(r => r.ok).length; for (const r of R) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' :: ' + r.notes : ''));
console.log(pass + ' of ' + R.length + ' passed'); fs.writeFileSync(path.join(HERE, 'pool-results.json'), JSON.stringify({at: new Date().toISOString(), results: R}, null, 1));
