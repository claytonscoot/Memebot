// Transaction cost breakdown from confirmed on-chain transactions (research only; read-only RPC; no signer).
// Run: node bot/research/txcosts.mjs <wallet> [out.json]. Uses the public Solana RPC (or RPC_URL). For every transaction of
// the bot wallet: network fee (base 5,000 lamports per signature), priority fee (the rest of meta.fee), compute units, failed
// or not, SOL change, coin change, coin-account deposits created (refundable rent) and refunds (closed accounts), and which
// DEX programs the route used. DEX/LP fees are not a separate on-chain field: they are inside the swap price, so they are
// estimated from each venue's published fee rate and listed separately as an estimate.
import fs from 'node:fs';
const RPC = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
const wallet = process.argv[2], out = process.argv[3] || 'txcosts.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rpc(method, params, tries = 6) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(RPC, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
      if (r.status === 429) { await sleep(1500 * (i + 1)); continue; } const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; }
    catch (e) { if (i === tries - 1) throw e; await sleep(1000 * (i + 1)); }
  }
}
const DEX = {
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA': ['PumpSwap AMM', 0.25], '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': ['pump.fun bonding curve', 1.0],
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': ['Raydium AMM v4', 0.25], 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK': ['Raydium CLMM', null],
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C': ['Raydium CPMM', null], 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo': ['Meteora DLMM', null],
  'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB': ['Meteora pools', null], 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG': ['Meteora DAMM v2', null],
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc': ['Orca Whirlpool', null], 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN': ['Meteora DBC', null],
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4': ['Jupiter router', 0],
};
const sigs = []; let before;
for (;;) { const r = await rpc('getSignaturesForAddress', [wallet, {limit: 1000, before}]); if (!r?.length) break; sigs.push(...r); before = r[r.length - 1].signature; if (r.length < 1000) break; }
const rows = [];
for (const s of sigs) {
  let tx = null; try { tx = await rpc('getTransaction', [s.signature, {encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed'}]); } catch (e) { rows.push({sig: s.signature, unreadable: String(e.message).slice(0, 120)}); continue; } await sleep(250);
  if (!tx) continue;
  const keys = tx.transaction.message.accountKeys.map(k => k.pubkey || k), wi = keys.indexOf(wallet), m = tx.meta;
  const nSig = tx.transaction.signatures.length, base = 5000 * nSig, fee = m.fee;
  const programs = new Set(); for (const ix of tx.transaction.message.instructions) programs.add(ix.programId); for (const g of m.innerInstructions || []) for (const ix of g.instructions) programs.add(ix.programId);
  const dex = [...programs].filter(p => DEX[p] && DEX[p][0] !== 'Jupiter router').map(p => DEX[p][0]);
  const tok = {}; for (const b of m.preTokenBalances || []) if (b.owner === wallet) tok[b.mint] = (tok[b.mint] || 0) - (+b.uiTokenAmount.uiAmount || 0);
  for (const b of m.postTokenBalances || []) if (b.owner === wallet) tok[b.mint] = (tok[b.mint] || 0) + (+b.uiTokenAmount.uiAmount || 0);
  // refundable deposits: accounts that went from 0 lamports to >0 (created) or the reverse (closed), excluding the wallet itself
  let created = 0, closed = 0; keys.forEach((k, i) => { if (i === wi) return; const pre = m.preBalances[i], post = m.postBalances[i]; if (pre === 0 && post > 0 && post < 3e6) created += post; if (pre > 0 && pre < 3e6 && post === 0) closed += pre; });
  let cuPrice = null; for (const ix of tx.transaction.message.instructions) if (ix.programId === 'ComputeBudget111111111111111111111111111111' && ix.data) { try { const b = Buffer.from(bs58d(ix.data)); if (b[0] === 3) cuPrice = Number(b.readBigUInt64LE(1)); } catch (e) {} }
  rows.push({sig: s.signature, at: (tx.blockTime || 0) * 1000, slot: tx.slot, failed: !!m.err, err: m.err ? JSON.stringify(m.err).slice(0, 80) : null, feeLamports: fee, baseFeeLamports: Math.min(fee, base), priorityFeeLamports: Math.max(0, fee - base),
    cu: m.computeUnitsConsumed ?? null, cuPriceMicroLamports: cuPrice, solChangeLamports: wi >= 0 ? m.postBalances[wi] - m.preBalances[wi] : null, depositCreatedLamports: created, depositRefundLamports: closed,
    tokenChanges: Object.fromEntries(Object.entries(tok).filter(([, v]) => Math.abs(v) > 0)), dex, jupiter: programs.has('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')});
}
function bs58d(str) { const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; let n = 0n; for (const c of str) n = n * 58n + BigInt(A.indexOf(c)); const out = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; } for (const c of str) { if (c === '1') out.unshift(0); else break; } return out; }
const sum = (f, xs = rows) => xs.reduce((a, r) => a + (f(r) || 0), 0);
const swaps = rows.filter(r => r.jupiter);
fs.writeFileSync(out, JSON.stringify({at: Date.now(), wallet, n: rows.length, swaps: swaps.length, failed: rows.filter(r => r.failed).length,
  totals: {feeSol: sum(r => r.feeLamports) / 1e9, baseFeeSol: sum(r => r.baseFeeLamports) / 1e9, priorityFeeSol: sum(r => r.priorityFeeLamports) / 1e9, failedFeeSol: sum(r => r.failed ? r.feeLamports : 0) / 1e9,
    depositCreatedSol: sum(r => r.depositCreatedLamports) / 1e9, depositRefundSol: sum(r => r.depositRefundLamports) / 1e9},
  dexFeeTable: Object.fromEntries(Object.values(DEX).map(([n, f]) => [n, f])), rows}, null, 1));
console.log('done', rows.length, 'transactions,', swaps.length, 'Jupiter swaps');
