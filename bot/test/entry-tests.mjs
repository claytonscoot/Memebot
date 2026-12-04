// Entry rule tests for rules 2026-12-04b (Muse Addendum 6 items 1, 2, 4). Run: node bot/test/entry-tests.mjs
// Synthetic data only: no network, no key, nothing signed. Tests the exact functions the live bot calls (bot/xs.mjs).
import assert from 'node:assert/strict';
import {aboveLow6hPure, demandAdj, VC_VERSION} from '../xs.mjs';
const T = Date.parse('2026-12-04T14:00:00Z'), H = 3.6e6;
const candles = (n, low) => Array.from({length: n}, (_, i) => [T - (n - 1 - i) * H, low * 1.05, low, low * 1.02]); // [open, high, low, close]
let pass = 0; const t = (name, fn) => { fn(); pass++; console.log('PASS', name); };

// ---- Item 2: late-buy block (blocks at >= 25%) ----
const blocks = (h1, hist, price) => { const u = aboveLow6hPure(h1, hist, price, T); return u != null && u >= 25; };
t('30% above the 6-hour low blocks', () => { const u = aboveLow6hPure(candles(6, 1), [], 1.30, T); assert.ok(Math.abs(u - 30) < 1e-9); assert.equal(blocks(candles(6, 1), [], 1.30), true); });
t('10% above the 6-hour low does not block', () => assert.equal(blocks(candles(6, 1), [], 1.10), false));
t('exactly 25% blocks, 24.9% does not', () => { assert.equal(blocks(candles(6, 1), [], 1.25), true); assert.equal(blocks(candles(6, 1), [], 1.249), false); });
t('fewer than 4 hourly candles: unknown, does not block (current behavior)', () => {
  for (const n of [0, 1, 2, 3]) { assert.equal(aboveLow6hPure(candles(n, 1), [], 2.0, T), null); assert.equal(blocks(candles(n, 1), [], 2.0), false); } });
t('bot\'s own lower tick inside 6 h counts as the low', () => assert.ok(Math.abs(aboveLow6hPure(candles(6, 1), [[T - 2 * H, 0.8]], 1.0, T) - 25) < 1e-9));
// ---- Item 4: point-in-time ----
t('candles older than 6 h are ignored', () => { const h1 = [[T - 9 * H, 1, 0.1, 0.5], ...candles(5, 1)]; assert.ok(Math.abs(aboveLow6hPure(h1, [], 1.1, T) - 10) < 1e-9); });
t('candles or ticks stamped after decision time are ignored', () => {
  const h1 = [...candles(5, 1), [T + H, 1, 0.5, 0.6]]; assert.ok(Math.abs(aboveLow6hPure(h1, [[T + 60e3, 0.5]], 1.1, T) - 10) < 1e-9); });

// ---- Item 1: volume climax needs buying direction (vc-dir-v1) ----
const snap = (o = {}) => ({at: T - 10e3, s1h: {buyVolume: 50, sellVolume: 50, numNetBuyers: 0}, s6h: {}, ds: {volume: {m5: 1000, h6: 6000}}, ...o}); // 1000*72/6000 = 12x
t('climax with 5-min net buying earns +5', () => { const r = demandAdj(snap({s5m: {buyVolume: 70, sellVolume: 30, numNetBuyers: 4}}), T);
  assert.equal(r.adj.climax.pts, 5); assert.equal(r.adj.climax.dir, '5m'); assert.equal(r.adj.climax.v, VC_VERSION); assert.equal(r.pts, 5); });
t('climax with 5-min net SELLING is denied', () => { const r = demandAdj(snap({s5m: {buyVolume: 30, sellVolume: 70, numNetBuyers: -3}}), T);
  assert.equal(r.adj.climax.pts, 0); assert.equal(r.adj.climax.dir, 'denied'); assert.equal(r.pts, 0); });
t('climax, buy volume up but net buyers 0, is denied', () => assert.equal(demandAdj(snap({s5m: {buyVolume: 70, sellVolume: 30, numNetBuyers: 0}}), T).adj.climax.pts, 0));
t('climax, no 5-min fields, falls back to the 1-hour test', () => {
  const ok = demandAdj(snap({s1h: {buyVolume: 60, sellVolume: 40, numNetBuyers: 5}}), T); assert.equal(ok.adj.climax.dir, '1h'); assert.equal(ok.pts, 10); // +5 net buyers, +5 climax
  const no = demandAdj(snap(), T); assert.equal(no.adj.climax.dir, 'denied'); assert.equal(no.pts, 0); });
t('climax with no direction data at all is denied', () => assert.equal(demandAdj({at: T - 10e3, ds: {volume: {m5: 1000, h6: 6000}}}, T).pts, 0));
t('below 4x: no climax entry', () => assert.equal(demandAdj(snap({ds: {volume: {m5: 300, h6: 6000}}}), T).adj.climax, undefined));
// ---- Checklist 5 + 6: missing or stale data never adds points ----
t('missing snapshot: 0 points', () => { const r = demandAdj(null, T); assert.equal(r.pts, 0); assert.equal(r.adj.fresh, false); });
t('stale snapshot (121 s) with strong buying: 0 points', () => {
  const r = demandAdj(snap({at: T - 121e3, s1h: {buyVolume: 90, sellVolume: 10, numNetBuyers: 50, numOrganicBuyers: 100}, s6h: {numOrganicBuyers: 60}, s5m: {buyVolume: 90, sellVolume: 10, numNetBuyers: 9}}), T);
  assert.equal(r.pts, 0); assert.equal(r.adj.fresh, false); });
t('future-stamped snapshot: 0 points', () => assert.equal(demandAdj(snap({at: T + 60e3, s1h: {buyVolume: 90, sellVolume: 10, numNetBuyers: 5}}), T).pts, 0));
t('missing fields never add points', () => assert.equal(demandAdj({at: T - 10e3, s1h: {}, s6h: {}}, T).pts, 0));
t('range: -10 .. +13', () => {
  const best = demandAdj(snap({s1h: {buyVolume: 90, sellVolume: 10, numNetBuyers: 9, numOrganicBuyers: 100, holderChange: 1, liquidityChange: 1}, s6h: {numOrganicBuyers: 60}, s5m: {buyVolume: 9, sellVolume: 1, numNetBuyers: 1}}), T);
  const worst = demandAdj(snap({s1h: {buyVolume: 10, sellVolume: 90, numNetBuyers: -9, holderChange: -3, liquidityChange: -9}}), T);
  assert.equal(best.pts, 13); assert.equal(worst.pts, -10); });
console.log(`entry-tests: ${pass} passed`);
