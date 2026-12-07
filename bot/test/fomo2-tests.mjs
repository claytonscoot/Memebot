import {rankFomo2, fomoStep, FP2} from '../fomo.mjs';
let n = 0; const ok = (c, m) => { if (!c) { console.log('FAIL', m); process.exit(1); } n++; console.log('ok', m); };
const tok = (id, o = {}) => ({id, symbol: id, mcap: 400000, liquidity: 30000, holderCount: 800, usdPrice: 1, firstPool: {createdAt: new Date(Date.now() - 3 * 3.6e6).toISOString()},
  stats5m: {priceChange: 20, buyVolume: 9000, sellVolume: 4000}, stats1h: {priceChange: 80},
  audit: {mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 25, isSus: false}, ...o});
const r = rankFomo2([tok('A'), tok('A'), tok('MINT', {audit: {mintAuthorityDisabled: false, freezeAuthorityDisabled: true}}), tok('OURS'),
  tok('FLAT', {stats5m: {priceChange: 2, buyVolume: 9000, sellVolume: 4000}}), tok('SELL', {stats5m: {priceChange: 20, buyVolume: 4000, sellVolume: 9000}}),
  tok('THIN', {liquidity: 5000}), tok('NEW', {firstPool: {createdAt: new Date(Date.now() - 20 * 60e3).toISOString()}})], new Set(['OURS']));
ok(r.scanned === 7, 'duplicates counted once');
ok(r.picks.map(p => p.symbol).sort().join() === 'A,NEW', 'only safe rising coins with buyers pass (new coin allowed, under $1M allowed)');
ok(r.blocks['already ours'] === 1 && r.blocks['mint not off'] === 1 && r.blocks['buyers not ahead'] === 1 && r.blocks['liquidity under $10K'] === 1, 'block reasons counted');
ok(r.picks[0].liveBlocks.includes('under $1M market cap'), 'shows what the live bots would skip');
let t = 0, st = {}; const A = r.picks.find(p => p.symbol === 'A');
fomoStep(st, [A], {A: 0.96}, t, FP2); ok(!st.open.A, 'no entry when already faded 3%+ since the list');
fomoStep(st, [A], {A: 1}, t += 1e3, FP2); ok(st.open.A, 'paper entry');
fomoStep(st, [A], {A: 2.1}, t += 60e3, FP2); ok(st.open.A.half, 'half sold at +100%');
fomoStep(st, [A], {A: 1.5}, t += 60e3, FP2); ok(st.closed[0] && st.closed[0].why.startsWith('25% trail') && Math.abs(st.closed[0].pct - ((110 + 50) / 2 - 3)) < 0.2, 'trail exit; half at +110 and half at +50, minus 3%');
const many = Array.from({length: 8}, (_, i) => ({...A, mint: 'Z' + i, symbol: 'Z' + i}));
const px = Object.fromEntries(many.map(p => [p.mint, 1])); st = {}; fomoStep(st, many, px, 0, FP2);
ok(Object.keys(st.open).length === FP2.maxOpen, 'max 5 open');
console.log(n + ' fomo v2 tests passed');
{ const r2 = rankFomo2([tok('A1', {symbol: 'DUP', liquidity: 50000}), tok('A2', {symbol: 'dup', liquidity: 20000})]);
  if (!(r2.picks.length === 1 && r2.picks[0].mint === 'A1')) { console.log('FAIL copycat'); process.exit(1); } console.log('ok copycat blocked');
  const st2 = {}; fomoStep(st2, [r2.picks[0]], {A1: 1}, 0, FP2); fomoStep(st2, [], {}, 11 * 60e3, FP2);
  if (!(st2.closed[0]?.pct === -103)) { console.log('FAIL vanished', st2.closed[0]?.pct); process.exit(1); } console.log('ok vanished price = total loss'); }
