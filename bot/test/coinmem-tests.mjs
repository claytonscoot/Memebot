// coinmem-v1 tests: node bot/test/coinmem-tests.mjs
import fs from 'node:fs'; import os from 'node:os'; import assert from 'node:assert';
import {cmMerge, cmExtract, cmSave, cmLoad} from '../coinmem.mjs';
let pass = 0, n = 0; const ok = (name, f) => { n++; try { f(); pass++; console.log('PASS', name); } catch (e) { console.log('FAIL', name, e.message); } };
const H = 3.6e6, T = Date.now();
const bounce = {lossLock: {at: T - 18 * H, conf: 81, changed: true}, lastLossAt: T - 18 * H, reviews: [{at: T - 18 * H, ctx: {mktUp: 33, ch1h: -1}}], closed: [{at: T - 18 * H, pnl: -1.31}], tune: {minConf: 75, needBuyers: true}};
const auto = {lossLock: {at: T - 1 * H, conf: 71, changed: true}, lastLossAt: T - 1 * H, reviews: [{at: T - 1 * H, ctx: {mktUp: 20, ch1h: 1}}], closed: [{at: T - 3 * H, pnl: 0.5}, {at: T - 1 * H, pnl: -0.82}], tune: {minConf: 72}};
ok('merge keeps the newest loss lock and latest loss time', () => { const m = cmMerge(cmExtract(bounce, 'b'), cmExtract(auto, 'a')); assert.equal(m.lossLock.at, T - H); assert.equal(m.lossLock.src, 'a'); assert.equal(m.lastLossAt, T - H); });
ok('merge keeps both bots\' loss reviews and only winning sales', () => { const m = cmMerge(cmExtract(bounce, 'b'), cmExtract(auto, 'a')); assert.equal(m.reviews.length, 2); assert.equal(m.wins.length, 1); assert.equal(m.wins[0].pnl, 0.5); });
ok('merge takes the stricter tuned minimums', () => { const m = cmMerge(cmExtract(bounce, 'b'), cmExtract(auto, 'a')); assert.equal(m.tune.minConf, 75); assert.equal(m.tune.needBuyers, true); });
ok('merging the same memory twice changes nothing', () => { const a = cmMerge(cmExtract(bounce, 'b'), null), b = cmMerge(a, cmExtract(bounce, 'b')); assert.deepEqual(a, b); });
ok('save merges into the coin file (two bots in turn)', () => { const root = fs.mkdtempSync(os.tmpdir() + '/cm-'); cmSave(root, 'MINT', cmExtract(bounce, 'b')); cmSave(root, 'MINT', cmExtract(auto, 'a')); const m = cmLoad(root, 'MINT'); assert.equal(m.reviews.length, 2); assert.equal(m.lossLock.src, 'a'); fs.rmSync(root, {recursive: true}); });
console.log(`${pass}/${n} passed`); if (pass !== n) process.exitCode = 1;
