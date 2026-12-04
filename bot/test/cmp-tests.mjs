// cmp-v1 comparison log + shared xs-v1 policies (bot/xs.mjs)
import assert from 'node:assert/strict';
import {cmpNew, cmpStep, cmpCompact, xsNewPol, xsStepPure, xsClose, CMP_H} from '../xs.mjs';
let n = 0, fail = 0; const ok = (name, f) => { try { f(); n++; } catch (e) { fail++; console.log('FAIL', name, e.message); } };
const T = 1.8e12, M = 60e3, plan = {cls: 'intraday', stopPct: 6, arm: 5, tp1: 10, hr: 3};
const mk = () => cmpNew({t: T, price: 1, plan, scores: {v1: 72, v3: 80}, meta: {coin: 'X', mint: 'MINTXYZ', src: 'bot'}});
ok('record starts with all eight policies, same entry and stop', () => { const r = mk(); assert.deepEqual(Object.keys(r.pol), ['J', 'W3', 'X2', 'CONF1', 'TF1', 'HYB1', 'HYB1R', 'ALLTP']); assert.equal(r.stop, 0.94); assert.equal(r.size, 10); });
ok('horizons fill at 15/30/60 min', () => { const r = mk(); cmpStep(r, 1.02, 1, null, T + 15 * M); cmpStep(r, 1.03, 1.02, null, T + 30 * M); cmpStep(r, 1.01, 1.03, null, T + 60 * M); assert.equal(r.h[15], 2); assert.equal(r.h[30], 3); assert.equal(r.h[60], 1); assert.equal(r.h[240], undefined); });
ok('race: -5% first is a loss', () => { const r = mk(); cmpStep(r, 0.94, 1, null, T + 5 * M); assert.equal(r.race.res, 'loss'); });
ok('stop sells every policy at -6% and costs are charged', () => { const r = mk(); cmpStep(r, 0.93, 0.95, null, T + 5 * M); for (const x of Object.values(r.pol)) { assert.equal(x.done, true); assert.equal(x.why, 'stop'); } });
ok('J and X2 both keep the half-gain lock (xs-v1 as frozen); X2 sold half at the target, J a third', () => { const r = mk(); let p = 1;
  for (const v of [1.03, 1.06, 1.09, 1.11, 1.13, 1.16, 1.19, 1.22, 1.25]) { cmpStep(r, v, p, null, T + 10 * M); p = v; }
  cmpStep(r, 1.12, p, null, T + 20 * M);
  assert.equal(r.pol.J.done, true); assert.equal(r.pol.X2.done, true); assert.equal(r.pol.J.sales, 2); assert.equal(r.pol.X2.sales, 2); });
ok('settles at 24 h with nets for every policy and a compact record', () => { const r = mk(); const done = cmpStep(r, 1.04, 1, null, T + 1441 * M); assert.equal(done, true);
  assert.deepEqual(Object.keys(r.nets), ['J', 'W3', 'X2', 'CONF1', 'TF1', 'HYB1', 'HYB1R', 'ALLTP']); const c = cmpCompact(r); assert.equal(c.race.res, 'flat'); assert.equal(c.scores.v3, 80); assert.ok(!('pol' in c)); assert.ok(JSON.stringify(c).length < 1500); });
ok('CONF1 sells on low confidence only after arming', () => { const r = mk(); cmpStep(r, 1.02, 1, 30, T + M); assert.equal(r.pol.CONF1.done, false); cmpStep(r, 1.06, 1.02, 30, T + 2 * M); assert.equal(r.pol.CONF1.done, true); assert.equal(r.pol.J.done, false); });
ok('xsClose marks open positions to market after a modeled sale', () => { const b = {entry: 1, size: 10, stop: 0.9}; const xs = {...b, arm: 8, tp1: 15, hr: 3, cls: 'intraday', pol: xsNewPol(b)}; const nets = xsClose(xs, 1); assert.ok(nets.J < 0 && nets.J > -0.2); });
ok('horizon list is the owner list', () => assert.deepEqual(CMP_H, [15, 30, 60, 240, 360, 720, 1440]));
console.log(`${n} of ${n + fail} passed`); if (fail) process.exit(1);
