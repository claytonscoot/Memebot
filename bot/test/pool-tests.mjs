// Shared idle-watch pool tests (pool-v2). Run: node bot/test/pool-tests.mjs
import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath} from 'node:url';
import {decide, wakeWhy, recall, features, probePick, confTrend, PROBE_CATS, P} from '../pool.mjs';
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
test('wake signals: score JUMP, momentum, daily strength; a high standing score alone does NOT block parking (v1 bug: nothing parked)', () => {
  ok(wakeWhy({score: 10, f: {scoreJump: 12}}) && wakeWhy({score: 10, ch1h: 3.2}) && wakeWhy({score: 10, ch24h: 9}), 'missing a wake'); ok(!wakeWhy({score: 30, supportPts: 0, ch1h: 1, ch24h: 2}), 'woke without signal');
  ok(!wakeWhy({score: 85, supportPts: 10, ch1h: 1, ch24h: 2}), 'standing score woke'); ok(decide({hunt: [bot('a', {sig: {score: 80, supportPts: 10, ch1h: 0, ch24h: 0}})], parked: {}, t: T}).park.length === 1, 'high-score weak coin not parked');
  return 'breakouts and daily strength wake a coin even far from support'; });
test('wakes at most 3 per check, best first, and only with free slots', () => {
  const parked = Object.fromEntries('abcde'.split('').map((k, i) => [k, {since: T - 60 * M, sig: {score: 50 + i, f: {scoreJump: 10 + i}}}]));
  const d = decide({hunt: [], parked, t: T, lastProbeAt: T}); ok(d.wake.length === 3 && d.wake[0].key === 'e', JSON.stringify(d.wake));
  ok(decide({hunt: [], parked, t: T, lastProbeAt: T, freeSlots: 1}).wake.length === 1, 'slot limit ignored');
  ok(decide({hunt: [], parked, t: T, level: 2}).wake.length === 0, 'woke at level 2'); });
test('recall probe every 20 min, stratified (category + selection probability recorded)', () => {
  const parked = {a: {since: T - 90 * M, sig: {score: 10}}, b: {since: T - 40 * M, sig: {score: 44}}};
  const d = decide({hunt: [], parked, t: T, lastProbeAt: T - 21 * M, probeIdx: 0, rand: () => 0}); // category 0 = nearly qualifying
  ok(d.wake.length === 1 && d.wake[0].key === 'b' && d.wake[0].probe && d.wake[0].cat === 'nearly' && d.wake[0].prob === 1, JSON.stringify(d.wake));
  const d2 = decide({hunt: [], parked, t: T, lastProbeAt: T - 21 * M, probeIdx: 6, rand: () => 0.99});
  ok(d2.wake[0].cat === 'random' && d2.wake[0].prob === 0.5 && d2.wake[0].key === 'b', JSON.stringify(d2.wake));
  ok(decide({hunt: [], parked, t: T, lastProbeAt: T - 10 * M}).wake.length === 0, 'probe too often'); });
test('probe round robin skips empty categories and covers all 7 over time', () => {
  const parked = [{key: 'x', sig: {score: 30}}]; const seen = new Set(); let i = 0;
  for (let k = 0; k < 14; k++) { const p = probePick(parked, T, i, () => 0); seen.add(p.cat); i = p.nextIdx; }
  ok(seen.size === 1 && seen.has('random'), [...seen].join()); ok(PROBE_CATS.length === 7, 'cats');
  const all = [{key: 'n', sig: {score: 45}}, {key: 'i', sig: {score: 30}, parkScore: 20}, {key: 'w', sig: {score: 10}}, {key: 'z', promotedAt: T - M, sig: {score: 30}}, {key: 'd', sig: {score: null}}, {key: 'v', sig: {score: 30, f: {swingPct: 9}}}];
  const cats = new Set(); i = 0; for (let k = 0; k < 7; k++) { const p = probePick(all, T, i, () => 0); cats.add(p.cat); i = p.nextIdx; }
  ok(cats.size === 7, [...cats].join()); return 'categories: ' + [...cats].join(', '); });
test('a probing bot is not parked again before its probe ends', () => { ok(decide({hunt: [bot('a', {probeUntil: T + M})], parked: {}, t: T}).park.length === 0, 'parked during probe'); });
test('recall counts probes that reached 70+ as misses', () => { const r = recall([{done: true, maxConf: 72}, {done: true, maxConf: 40}, {done: false, maxConf: 90}]); ok(r.probes === 2 && r.missed === 1, JSON.stringify(r)); });
test('never parks a coin with a live cash reservation or whose ownership is elsewhere', () => {
  const d = decide({hunt: [bot('a', {reserved: true}), bot('b', {owned: false})], parked: {}, t: T}); ok(d.park.length === 0, 'parked ' + d.park.map(x => x.key)); });
test('confidence rising 5+ points in 5 min = developing: keeps the thread', () => {
  const confHist = [[T - 5 * M, 30], [T - 3 * M, 33], [T, 38]]; ok(confTrend(confHist, T) === 8, 'trend');
  ok(decide({hunt: [bot('a', {conf: 38, confHist})], parked: {}, t: T}).park.length === 0, 'parked a developing coin'); });
test('replacement pressure: weak falling coin parks early (5 min) when a stronger parked coin waits for a slot', () => {
  const h = bot('a', {conf: 20, startedAt: T - 6 * M, lowSince: T - 6 * M, confHist: [[T - 5 * M, 25], [T - 2 * M, 22], [T, 20]]});
  const parked = {p: {since: T - 60 * M, sig: {score: 60, f: {breakout: true}}}};
  const d = decide({hunt: [h], parked, t: T, level: 1, freeSlots: 0, lastProbeAt: T});
  ok(d.park.length === 1 && d.park[0].key === 'a' && d.wake.length === 1 && d.wake[0].key === 'p', JSON.stringify(d));
  ok(decide({hunt: [h], parked: {}, t: T, level: 1, freeSlots: 0}).park.length === 0, 'early park without a waiting coin');
  ok(decide({hunt: [{...h, conf: 40}], parked, t: T, level: 1, freeSlots: 0}).park.length === 0, 'early-parked a coin at 40'); });
test('movement triggers are POSITIVE only; a big drop wakes only as a recovery check with a higher low or easing selling', () => {
  ok(!wakeWhy({score: 10, ch1h: -6, ch24h: -15}), 'drop alone woke');
  const w = wakeWhy({score: 10, ch1h: -1, ch24h: -15, f: {higherLow: true}}); ok(w && w.triggers.includes('recovery') && w.cls === 'structure', JSON.stringify(w));
  const w2 = wakeWhy({score: 10, ch1h: -1, ch24h: -15, f: {sellEasing: true}}); ok(w2 && w2.cls === 'recovery check', JSON.stringify(w2)); });
const bars = (n, fn) => Array.from({length: n}, (_, i) => ({t: T - (n - i + 1) * 3.6e6, ...fn(i)}));
test('features from closed candles: higher low, breakout, squeeze, volume, support recovery (forming candle ignored)', () => {
  const hl = bars(16, i => ({o: 1, h: 1.02, l: 0.9 + (i >= 13 ? (i - 12) * 0.02 : 0), c: 1, v: 100}));
  ok(features({h1: hl, price: 1.0, t: T}).higherLow, 'higher low');
  const bo = bars(16, i => ({o: 1, h: 1.02, l: 0.98, c: 1, v: 100})); ok(features({h1: bo, price: 1.05, t: T}).breakout, 'breakout'); ok(!features({h1: bo, price: 1.0, t: T}).breakout, 'false breakout');
  const sq = bars(16, i => i >= 13 ? {o: 1, h: 1.005, l: 0.995, c: 1, v: 100} : {o: 1, h: 1.05, l: 0.95, c: 1, v: 100}); ok(features({h1: sq, price: 1, t: T}).squeeze, 'squeeze');
  const va = bars(16, i => ({o: 1, h: 1.01, l: 0.99, c: 1 + (i >= 14 ? 0.01 * (i - 13) : 0), v: i >= 14 ? 500 : 100})); ok(features({h1: va, price: 1.02, t: T}).volAccel, 'volume');
  const sr = bars(16, i => ({o: 1, h: 1.02, l: i === 15 ? 0.899 : 0.95, c: 1, v: 100})); ok(features({h1: sr, price: 0.95, t: T, support: 0.9}).supportRecovery, 'support recovery');
  const forming = [...bo, {t: T - 10 * M, o: 1, h: 2, l: 0.5, c: 2, v: 1e6}]; ok(features({h1: forming, price: 1.0, t: T}).breakout === false, 'used the forming candle'); });
test('features from coin stats: buyers picking up, liquidity, easing sells, relative strength', () => {
  const info = {stats1h: {buyVolume: 7000, sellVolume: 3000, numBuys: 120, numNetBuyers: 15, liquidityChange: 4}, stats6h: {buyVolume: 30000, sellVolume: 30000, numBuys: 300}};
  const f = features({info, ch1h: 4, mktCh1h: -1}); ok(f.buyersUp && f.liqUp && f.sellEasing && f.relStrength === 5, JSON.stringify(f));
  const w = wakeWhy({score: 10, ch1h: 1, f: {buyersUp: true, buyShare1h: 0.7}}); ok(w && w.cls === 'participation', JSON.stringify(w)); return w.why; });
test('recall: TP/FP from wakes, FN/TN from probes, random-probe miss rate with a 95% interval, per trigger', () => {
  const r = recall([{done: true, maxConf: 72, cat: 'random'}, {done: true, maxConf: 30, cat: 'random'}, {done: true, maxConf: 20, cat: 'weak'}],
    [{done: true, maxConf: 75, triggers: ['breakout'], bought: true}, {done: true, maxConf: 40, triggers: ['buyersUp']}, {done: true, maxConf: 50, triggers: ['breakout'], detectedAt: 0, readyAt: 5000}]);
  ok(r.TP === 1 && r.FP === 2 && r.FN === 1 && r.TN === 2 && r.randomMissRate === 0.5 && r.randomMissCI95 && r.byTrigger.breakout.wakes === 2 && r.byTrigger.breakout.bought === 1 && r.latency.n === 1, JSON.stringify(r)); });
const pass = R.filter(r => r.ok).length; for (const r of R) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.notes ? ' :: ' + r.notes : ''));
console.log(pass + ' of ' + R.length + ' passed'); fs.writeFileSync(path.join(HERE, 'pool-results.json'), JSON.stringify({at: new Date().toISOString(), results: R}, null, 1));
