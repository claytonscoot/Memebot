// Read-only wallet audit: where did the money go? Writes out/audit.json. No keys needed.
import fs from 'node:fs';
const W = '8uWma3XFEVRWMHwwsHGRYkX5AoCoqz8MRUKRyWN25mra';
// Dec 3: the public mainnet-beta server kept refusing us (rate limits), so "Where the money went" stopped updating.
// Use the server's own RPC (same one the bots use) first, then fall back to the others.
const RPCS = [...new Set([process.env.RPC_URL, 'https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'].filter(Boolean))];
const SOL = 'So11111111111111111111111111111111111111112';
const OUT = process.env.AUDIT_OUT || 'out/audit.json';
// Incremental: reuse transactions already looked up last time, only fetch the new ones (the server runs this every 2 min)
let prev = null; try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
const known = new Map((prev?.txs || []).map(t => [t.sig, t]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rpc(method, params) {
  let last = '';
  for (let i = 0; i < 9; i++) {
    const url = RPCS[i % RPCS.length];
    try {
      const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}), signal: AbortSignal.timeout(20000)});
      if (!r.ok) { last = url + ' HTTP ' + r.status; await sleep(1000 * (i + 1)); continue; }
      const j = await r.json();
      if (j.error) { last = url + ' ' + JSON.stringify(j.error).slice(0, 120); await sleep(1000 * (i + 1)); continue; }
      return j.result;
    } catch (e) { last = url + ' ' + e.message; await sleep(1000 * (i + 1)); }
  }
  throw new Error(method + ' failed: ' + last);
}
async function solPriceAt(ms) {
  try { const r = await fetch(`https://api.binance.us/api/v3/klines?symbol=SOLUSDT&interval=1m&startTime=${ms - 60e3}&limit=2`); const j = await r.json(); return Number(j[0][4]); } catch (e) { return null; }
}
const sigs = [];
let before;
for (;;) { const r = await rpc('getSignaturesForAddress', [W, {limit: known.size ? 100 : 1000, before}]); const i = r.findIndex(x => known.has(x.signature)); if (i >= 0) { sigs.push(...r.slice(0, i)); break; } sigs.push(...r); if (r.length < (known.size ? 100 : 1000)) break; before = r[r.length - 1].signature; }
const txs = [...known.values()];
for (const s of sigs.reverse()) {
  let t; try { t = await rpc('getTransaction', [s.signature, {encoding: 'jsonParsed', maxSupportedTransactionVersion: 0}]); } catch (e) { console.error('skipped one transaction for now: ' + e.message.slice(0, 80)); break; } await sleep(150);
  if (!t) continue;
  const keys = t.transaction.message.accountKeys.map(k => k.pubkey);
  const i = keys.indexOf(W); if (i < 0) continue;
  const dSol = (t.meta.postBalances[i] - t.meta.preBalances[i]) / 1e9;
  const tokChanges = {};
  for (const b of t.meta.postTokenBalances || []) if (b.owner === W) tokChanges[b.mint] = (tokChanges[b.mint] || 0) + Number(b.uiTokenAmount.uiAmount || 0);
  for (const b of t.meta.preTokenBalances || []) if (b.owner === W) tokChanges[b.mint] = (tokChanges[b.mint] || 0) - Number(b.uiTokenAmount.uiAmount || 0);
  const feePayer = keys[0] === W;
  const created = (t.meta.innerInstructions || []).flatMap(x => x.instructions).concat(t.transaction.message.instructions).filter(x => x.parsed?.type === 'create' || x.parsed?.type === 'createIdempotent' || (x.program === 'system' && x.parsed?.type === 'createAccount')).length;
  const closed = (t.meta.innerInstructions || []).flatMap(x => x.instructions).concat(t.transaction.message.instructions).filter(x => x.parsed?.type === 'closeAccount').length;
  const kind = Object.values(tokChanges).some(v => Math.abs(v) > 0) ? 'swap' : dSol > 0 ? 'deposit' : 'other';
  txs.push({sig: s.signature, at: t.blockTime * 1000, err: !!t.meta.err, dSol, fee: feePayer ? t.meta.fee / 1e9 : 0, kind, tokChanges, created, closed});
}
// Dec 3 review fix: SOL that comes back from closing the wallet's own empty coin accounts (the server does this, and pays
// the fee) is a rent refund, not a deposit. A deposit is SOL sent in by someone else (the wallet didn't pay the fee).
for (const x of txs) if (x.kind === 'deposit' || x.kind === 'rent_refund') x.kind = x.closed > 0 || x.fee > 0 ? 'rent_refund' : x.dSol < 1e-5 ? 'other' : 'deposit'; // dust "deposits" of 1 lamport are spam
const deposits = txs.filter(x => x.kind === 'deposit');
for (const d of deposits) if (!d.solPrice) d.solPrice = await solPriceAt(d.at);
const nowPrice = await solPriceAt(Date.now() - 120e3);
const bal = (await rpc('getBalance', [W])).value / 1e9;
let accts = [];
// The coin-account lookup is the call the free Solana servers refuse most (403/429). If it fails, keep the last list
// so the rest of the panel still refreshes.
try {
  for (const prog of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
    const r = await rpc('getTokenAccountsByOwner', [W, {programId: prog}, {encoding: 'jsonParsed'}]);
    for (const a of r.value) { const i = a.account.data.parsed.info; accts.push({acct: a.pubkey, mint: i.mint, ui: Number(i.tokenAmount.uiAmount || 0), lamports: a.account.lamports / 1e9}); }
  }
} catch (e) { console.error('coin accounts: kept the last list (' + e.message.slice(0, 80) + ')'); accts = (prev?.accounts || []).map(a => ({...a})); }
const mints = accts.filter(a => a.ui > 0).map(a => a.mint);
let px = {};
if (mints.length) { try { px = await (await fetch('https://lite-api.jup.ag/price/v3?ids=' + mints.join(','))).json(); } catch (e) {} }
for (const a of accts) a.usd = a.ui * (Number(px[a.mint]?.usdPrice) || 0);
const out = {at: Date.now(), wallet: W, solNow: bal, solPriceNow: nowPrice, deposits, fees: txs.reduce((s, x) => s + x.fee, 0), nTx: txs.length, failedTx: txs.filter(x => x.err).length,
  swaps: txs.filter(x => x.kind === 'swap').length, others: txs.filter(x => x.kind === 'other'), rentRefunds: txs.filter(x => x.kind === 'rent_refund').reduce((a, x) => a + x.dSol, 0), accounts: accts, rentLocked: accts.reduce((s, a) => s + a.lamports, 0), txs};
fs.mkdirSync(OUT.replace(/\/[^/]+$/, ''), {recursive: true}); fs.writeFileSync(OUT + '.tmp', JSON.stringify(out)); fs.renameSync(OUT + '.tmp', OUT);
console.log(JSON.stringify({solNow: bal, solPriceNow: nowPrice, deposits: deposits.map(d => [new Date(d.at).toISOString(), d.dSol, d.solPrice]), fees: out.fees, nTx: out.nTx, failed: out.failedTx, accounts: accts.length, rentLocked: out.rentLocked}, null, 1));
