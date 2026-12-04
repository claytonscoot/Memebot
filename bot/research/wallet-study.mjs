// READ-ONLY research (Dec 4): pull the owner's manual wallet swap history + GeckoTerminal candles around each trade.
// Never signs, never touches keys. Output: out/swaps.json, out/coins.json, out/candles/<pool>_<ts>.json
import fs from 'fs';
const W = process.env.WALLET;
const RPCS = (process.env.RPCS || 'https://api.mainnet-beta.solana.com').split(',');
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync('out/candles', {recursive: true});
let rr = 0;
const stats = {};
async function rpc(method, params, tries = 8, nullOk = true) {
  for (let i = 0; i < tries; i++) {
    const url = RPCS[(rr++) % RPCS.length];
    try {
      const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
      if (r.status === 429 || r.status >= 500) { await sleep(1500 * (i + 1)); continue; }
      const j = await r.json(); if (j.error) { if (/rate|429|limit/i.test(JSON.stringify(j.error))) { await sleep(1500 * (i + 1)); continue; } throw new Error(JSON.stringify(j.error)); }
      stats[url + ' ' + (j.result == null ? 'null' : 'ok')] = (stats[url + ' ' + (j.result == null ? 'null' : 'ok')] || 0) + 1;
      if (j.result == null && !nullOk) { await sleep(800 * (i + 1)); continue; }
      return j.result;
    } catch (e) { if (i === tries - 1) throw e; await sleep(1000 * (i + 1)); }
  }
  throw new Error('rpc failed ' + method);
}
const phase = process.env.PHASE || 'all';
const QUOTES = {
  'So11111111111111111111111111111111111111112': 'SOL',
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
};
async function txRec(sig, t) {
  const tx = await rpc('getTransaction', [sig, {encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed'}], 14, false);
  if (!tx || !tx.meta) return null;
  const keys = tx.transaction.message.accountKeys.map(k => k.pubkey || k);
  const signers = tx.transaction.message.accountKeys.filter(k => k.signer).map(k => k.pubkey);
  const payer = keys[0], wi = keys.indexOf(W);
  const solD = wi >= 0 ? (tx.meta.postBalances[wi] - tx.meta.preBalances[wi]) / 1e9 : 0;
  const d = {}, other = {};
  const add = (b, sign) => { const tgt = b.owner === W ? d : other; const k = b.owner === W ? b.mint : b.mint + '|' + b.owner; tgt[k] = (tgt[k] || 0) + sign * Number(b.uiTokenAmount.uiAmountString || 0); };
  (tx.meta.preTokenBalances || []).forEach(b => add(b, -1));
  (tx.meta.postTokenBalances || []).forEach(b => add(b, +1));
  for (const o of [d, other]) for (const k of Object.keys(o)) if (Math.abs(o[k]) < 1e-12) delete o[k];
  const progs = [...new Set((tx.transaction.message.instructions || []).map(i => i.programId))];
  const logs = (tx.meta.logMessages || []).filter(l => /Instruction:|Program log: [A-Z]/.test(l)).slice(0, 12);
  return {sig, t: tx.blockTime ?? t, payer: payer === W, payerKey: payer, wSigned: signers.includes(W), solD, fee: tx.meta.fee / 1e9, d, other, progs, logs};
}
if (phase === 'retry') {
  const sigs = JSON.parse(fs.readFileSync('out/sigs.json'));
  const old = JSON.parse(fs.readFileSync('out/swaps.json'));
  const seen = new Map(old.map(x => [x.sig, x]));
  // keep: fetched records with no wallet token move (fee-only); refetch everything else (failed, missing, token moves)
  const out = old.filter(x => !x.fail && !(x.d && Object.keys(x.d).length) && !x.other);
  const okRich = old.filter(x => x.other && !x.fail); out.push(...okRich);
  const done = new Set(out.map(x => x.sig));
  const todo = sigs.filter(([sig]) => !done.has(sig) && !(seen.has(sig) && !seen.get(sig).fail && !(seen.get(sig).d && Object.keys(seen.get(sig).d).length)));
  console.log('retry todo', todo.length, 'of', sigs.length);
  let n = 0;
  for (const [sig, t] of todo) {
    let r = null; try { r = await txRec(sig, t); } catch (e) { r = {sig, t, fail: String(e).slice(0, 120)}; }
    if (r && (r.fail || r.payer || r.wSigned || Object.keys(r.d).length)) out.push(r); else if (r) out.push({sig, t, skip: 1});
    n++; await sleep(300);
    if (n % 25 === 0) console.log('retry', n, '/', todo.length, JSON.stringify(stats));
  }
  // never lose records: write only at the end, merged with every sig
  fs.writeFileSync('out/swaps.json', JSON.stringify(out.sort((a, b) => a.t - b.t)));
  console.log('retry done', out.filter(x => x.fail).length, 'still failed', JSON.stringify(stats));
}
if (phase === 'all' || phase === 'swaps') {
  let before = null, sigs = [];
  while (true) {
    const p = {limit: 1000}; if (before) p.before = before;
    const r = await rpc('getSignaturesForAddress', [W, p]);
    if (!r.length) break; sigs.push(...r); before = r[r.length - 1].signature;
    console.log('sigs', sigs.length, new Date(r[r.length - 1].blockTime * 1000).toISOString());
    if (r.length < 1000 || sigs.length > 30000) break;
  }
  sigs = sigs.filter(s => !s.err);
  fs.writeFileSync('out/sigs.json', JSON.stringify(sigs.map(s => [s.signature, s.blockTime])));
  const swaps = []; let done = 0;
  const work = sigs.slice(); const N = 2;
  await Promise.all(Array.from({length: N}, async () => {
    while (work.length) {
      const s = work.shift();
      let tx; try { tx = await rpc('getTransaction', [s.signature, {encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed'}], 6, false); } catch (e) { swaps.push({sig: s.signature, t: s.blockTime, fail: String(e).slice(0, 100)}); continue; }
      done++; if (done % 50 === 0) { console.log('tx', done, '/', sigs.length, JSON.stringify(stats)); fs.writeFileSync('out/swaps.json', JSON.stringify(swaps)); }
      if (!tx || !tx.meta) continue;
      const keys = tx.transaction.message.accountKeys.map(k => k.pubkey || k);
      const payer = keys[0];
      const wi = keys.indexOf(W);
      const solD = wi >= 0 ? (tx.meta.postBalances[wi] - tx.meta.preBalances[wi]) / 1e9 : 0;
      const d = {};
      const add = (b, sign) => { if (b.owner !== W) return; const k = b.mint; d[k] = (d[k] || 0) + sign * Number(b.uiTokenAmount.uiAmountString || 0); };
      (tx.meta.preTokenBalances || []).forEach(b => add(b, -1));
      (tx.meta.postTokenBalances || []).forEach(b => add(b, +1));
      for (const k of Object.keys(d)) if (Math.abs(d[k]) < 1e-12) delete d[k];
      const progs = [...new Set((tx.transaction.message.instructions || []).map(i => i.programId))];
      // keep anything where the wallet paid, or any token balance moved
      if (payer !== W && !Object.keys(d).length) continue;
      swaps.push({sig: s.signature, t: tx.blockTime, payer: payer === W, solD, fee: tx.meta.fee / 1e9, d, progs});
    }
  }));
  swaps.sort((a, b) => a.t - b.t);
  fs.writeFileSync('out/swaps.json', JSON.stringify(swaps, null, 0));
  console.log('wallet events', swaps.length, JSON.stringify(stats));
}
// ---- GeckoTerminal ----
async function gt(path) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch('https://api.geckoterminal.com/api/v2' + path, {headers: {accept: 'application/json;version=20230302'}});
    if (r.status === 429) { await sleep(15000); continue; }
    await sleep(2200);
    if (!r.ok) return {err: r.status};
    return await r.json();
  }
  return {err: 429};
}
if (phase === 'all' || phase === 'candles' || phase === 'retry') {
  const swaps = JSON.parse(fs.readFileSync('out/swaps.json'));
  // token events: a non-quote mint whose balance changed while SOL or a quote moved the other way
  const byMint = {};
  for (const s of swaps) for (const [m, q] of Object.entries(s.d || {})) { if (QUOTES[m]) continue; (byMint[m] ||= []).push({t: s.t, q}); }
  const coins = {};
  const mints = Object.keys(byMint);
  console.log('mints', mints.length);
  for (const m of mints) {
    const tok = await gt('/networks/solana/tokens/' + m);
    const pools = await gt('/networks/solana/tokens/' + m + '/pools?page=1');
    coins[m] = {token: tok?.data?.attributes || tok, pools: (pools?.data || []).map(p => ({id: p.attributes.address, name: p.attributes.name, dex: p.relationships?.dex?.data?.id, created: p.attributes.pool_created_at, liq: p.attributes.reserve_in_usd, fdv: p.attributes.fdv_usd, mc: p.attributes.market_cap_usd, price: p.attributes.base_token_price_usd, base: p.relationships?.base_token?.data?.id}))};
    // candles: for each buy cluster, 1000 one-minute candles ending 6h after the buy (covers ~10.7h before)
    const buys = byMint[m].map(e => e.t).sort();
    const anchors = []; for (const t of buys) if (!anchors.length || t - anchors[anchors.length - 1] > 3 * 3600) anchors.push(t);
    coins[m].candles = [];
    const poolList = coins[m].pools.slice(0, 4);
    for (const a of anchors) {
      for (const p of poolList) {
        if (p.created && Date.parse(p.created) / 1000 > a + 60) continue;
        const tokSide = p.base && p.base.endsWith(m) ? 'base' : 'quote';
        const c = await gt(`/networks/solana/pools/${p.id}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&token=${tokSide}&before_timestamp=${a + 6 * 3600}`);
        const list = c?.data?.attributes?.ohlcv_list || [];
        const f = `out/candles/${p.id}_${a}.json`; fs.writeFileSync(f, JSON.stringify(list));
        coins[m].candles.push({anchor: a, pool: p.id, n: list.length, file: f});
        // also hourly candles for 7 days back (day-age / 24h context)
        const h = await gt(`/networks/solana/pools/${p.id}/ohlcv/hour?aggregate=1&limit=200&currency=usd&token=${tokSide}&before_timestamp=${a + 24 * 3600}`);
        fs.writeFileSync(`out/candles/${p.id}_${a}_h.json`, JSON.stringify(h?.data?.attributes?.ohlcv_list || []));
        if (list.length > 50) break;
      }
    }
    console.log(m, coins[m].token?.symbol, anchors.length, coins[m].candles.map(c => c.n).join(','));
  }
  fs.writeFileSync('out/coins.json', JSON.stringify(coins, null, 1));
  // SOL price, hourly, ~40 days (Raydium SOL/USDC)
  const sol = []; let bt = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 2; i++) { const h = await gt(`/networks/solana/pools/58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2/ohlcv/hour?aggregate=1&limit=1000&currency=usd&before_timestamp=${bt}`); const l = h?.data?.attributes?.ohlcv_list || []; sol.push(...l); if (!l.length) break; bt = l[l.length - 1][0]; }
  fs.writeFileSync('out/sol.json', JSON.stringify(sol));
}
