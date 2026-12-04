// Resource manager v2 tests (MB-50). Run: node bot/test/resource-tests.mjs
import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath} from 'node:url';
import {step, fresh, L, stateName, growth} from '../resource.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url)), R = [];
const test = (n, f) => { try { R.push({name: n, ok: true, notes: f()}); } catch (e) { R.push({name: n, ok: false, notes: e.message}); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const feed = (st, vals, t0 = 0, dt = 5e3) => { let s = st, t = t0; const lv = []; for (const v of vals) { s = step(s, v, t); lv.push(s.level); t += dt; } return {s, lv, t}; };
test('Restrict points (MiB of RSS)', () => {
  ok(feed(fresh(0), [1200]).s.level === 0, 'L0'); ok(feed(fresh(0), [1383]).s.level === 1, 'L1'); ok(feed(fresh(0), [1621]).s.level === 2, 'L2'); ok(feed(fresh(0), [1764]).s.level === 3, 'L3');
  return '1,383 / 1,621 / 1,764 MiB (= the v1 1.45e9 / 1.7e9 / 1.85e9 bytes)';
});
test('No flapping between restrict and resume points', () => {
  const {lv} = feed(fresh(0), [1390, 1370, 1395, 1300, 1390, 1290, 1385]); ok(lv.every(x => x === 1), 'flapped: ' + lv);
  return 'level 1 held while memory moved between 1,290 and 1,395 MiB (resume point 1,280)';
});
test('Gradual resume: one level at a time, 30 s below each resume point', () => {
  let {s, t} = feed(fresh(0), [1800]); ok(s.level === 3, 'start L3');
  ({s, t} = feed(s, Array(6).fill(1400), t)); ok(s.level === 3, 'resumed before 30 s');
  ({s, t} = feed(s, [1400], t)); ok(s.level === 2, 'expected L2 after 30 s below 1,508, got ' + s.level);
  ({s, t} = feed(s, Array(7).fill(1400), t)); ok(s.level === 1, 'expected L1 after 30 s below 1,416, got ' + s.level);
  ({s, t} = feed(s, Array(20).fill(1400), t)); ok(s.level === 1, '1,400 is above the L1 resume point 1,280: must stay L1');
  return 'at 1,400 MiB: 3 held 25 s, 3->2 at 30 s, 2->1 30 s later, then held at 1 (needs < 1,280)';
});
test('Gradual resume all the way down', () => {
  let {s, t} = feed(fresh(0), [1800]); const seq = []; for (let i = 0; i < 40; i++) { s = step(s, 1200, t); t += 5e3; seq.push(s.level); }
  ok(s.level === 0, 'did not reach 0'); const firstAt = k => seq.indexOf(k);
  ok(firstAt(2) >= 5 && firstAt(1) - firstAt(2) >= 6 && firstAt(0) - firstAt(1) >= 6, 'steps too fast: ' + seq.join(''));
  return '3 -> 2 -> 1 -> 0, each step after 30 s: ' + seq.join('');
});
test('Fast growth escalates early', () => {
  const vals = [1250, 1270, 1290, 1310, 1330, 1350, 1370]; // +240 MiB/min, still under 1,383
  const {s} = feed(fresh(0), vals); ok(s.level >= 1 && vals.at(-1) < 1383, 'expected early level 1, got ' + s.level + ' slope ' + s.slope);
  return 'climbing ' + s.slope.toFixed(0) + ' MiB/min at 1,370 MiB -> level ' + s.level + ' before reaching 1,383';
});
test('Slow drift does not escalate', () => {
  const {s} = feed(fresh(0), Array.from({length: 12}, (_, i) => 1300 + i)); ok(s.level === 0, 'escalated on slow drift'); return '12 MiB/min drift at 1,311 MiB stays NORMAL';
});
test('Growth slope math', () => { const g = growth(Array.from({length: 13}, (_, i) => ({t: i * 5e3, v: 1000 + i * 10})), 60e3); ok(Math.abs(g - 120) < 0.01, 'slope ' + g); return '+10 MiB per 5 s = 120 MiB/min'; });
test('State names', () => {
  ok(stateName({level: 0, rssMiB: 1200}) === 'NORMAL' && stateName({level: 0, rssMiB: 1310}) === 'ELEVATED' && stateName({level: 1, rssMiB: 1400}) === 'DISCOVERY LIMITED' && stateName({level: 2}) === 'IDLE WORKLOAD REDUCED' && stateName({level: 3}) === 'NEW PURCHASES DEFERRED' && stateName({level: 0, rssMiB: 1200, recovering: true}) === 'RECOVERING' && stateName({level: 3, protectiveDegraded: true}) === 'PROTECTIVE EXECUTION DEGRADED', 'names');
  return 'all 7 states';
});
const pass = R.filter(r => r.ok).length; for (const r of R) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' :: ' + r.notes);
console.log(pass + ' of ' + R.length + ' passed'); fs.writeFileSync(path.join(HERE, 'resource-results.json'), JSON.stringify({at: new Date().toISOString(), results: R}, null, 1));
