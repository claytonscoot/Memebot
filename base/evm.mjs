// Minimal Base (EVM) toolkit, no npm install: key -> address, EIP-1559 signing, JSON-RPC, ERC-20 calls.
// Signing uses the bundled @noble libraries (vendor/noble.mjs). Tested against viem's output (base/test/evm-test.mjs).
import {secp256k1, keccak_256} from './vendor/noble.mjs';

export const CHAIN_ID = 8453;
const RPCS = [process.env.BASE_RPC_URL, 'https://mainnet.base.org', 'https://base-rpc.publicnode.com'].filter(Boolean);

const hexToBytes = h => { h = h.replace(/^0x/, ''); if (h.length % 2) h = '0' + h; return Uint8Array.from(h.match(/../g) || [], b => parseInt(b, 16)); };
const bytesToHex = b => '0x' + Buffer.from(b).toString('hex');
export const keccak = b => bytesToHex(keccak_256(typeof b === 'string' ? hexToBytes(b) : b));
const big = x => BigInt(x ?? 0);
const qty = x => '0x' + big(x).toString(16);

export function addressOf(privHex) {
  const pub = secp256k1.getPublicKey(hexToBytes(privHex), false).slice(1);
  const a = keccak(pub).slice(-40), h = keccak(Buffer.from(a)).slice(2);
  return '0x' + [...a].map((c, i) => parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c).join('');
}

// RLP
function rlp(x) {
  if (Array.isArray(x)) { const body = Buffer.concat(x.map(rlp)); return Buffer.concat([lenPrefix(body.length, 0xc0), body]); }
  const b = Buffer.from(x);
  if (b.length === 1 && b[0] < 0x80) return b;
  return Buffer.concat([lenPrefix(b.length, 0x80), b]);
}
function lenPrefix(n, off) { if (n < 56) return Buffer.from([off + n]); const h = hexToBytes(n.toString(16)); return Buffer.from([off + 55 + h.length, ...h]); }
const intBytes = v => { v = big(v); return v === 0n ? new Uint8Array() : hexToBytes(v.toString(16)); };

export function signTx1559(tx, privHex) {
  const fields = [intBytes(CHAIN_ID), intBytes(tx.nonce), intBytes(tx.maxPriorityFeePerGas), intBytes(tx.maxFeePerGas), intBytes(tx.gas), hexToBytes(tx.to), intBytes(tx.value || 0), hexToBytes(tx.data || '0x'), []];
  const unsigned = Buffer.concat([Buffer.from([2]), rlp(fields)]);
  const sig = secp256k1.sign(keccak_256(unsigned), hexToBytes(privHex), {lowS: true});
  const signed = Buffer.concat([Buffer.from([2]), rlp([...fields, intBytes(sig.recovery), intBytes(sig.r), intBytes(sig.s)])]);
  return bytesToHex(signed);
}

// JSON-RPC with fallback
let rpcIdx = 0;
export async function rpc(method, params = []) {
  let last;
  for (let i = 0; i < RPCS.length; i++) {
    const url = RPCS[(rpcIdx + i) % RPCS.length];
    try {
      const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}), signal: AbortSignal.timeout(15000)});
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message || 'rpc error'); e.rpc = true; throw e; }
      rpcIdx = (rpcIdx + i) % RPCS.length; return j.result;
    } catch (e) { last = e; if (e.rpc && !/rate|limit|429|timeout/i.test(e.message)) throw e; }
  }
  throw last;
}

const pad = (h, n = 64) => h.replace(/^0x/, '').toLowerCase().padStart(n, '0');
export const call = (to, data) => rpc('eth_call', [{to, data}, 'latest']);
export const ethBalance = async a => big(await rpc('eth_getBalance', [a, 'latest']));
export const erc20Balance = async (token, a) => big(await call(token, '0x70a08231' + pad(a)));
export const erc20Allowance = async (token, owner, spender) => big(await call(token, '0xdd62ed3e' + pad(owner) + pad(spender)));
export const erc20Decimals = async token => Number(big(await call(token, '0x313ce567')));
export const approveData = (spender, amount) => '0x095ea7b3' + pad(spender) + pad(big(amount).toString(16));

// Send a transaction and wait for it. Throws if it reverts or isn't mined in ~90 s.
export async function send(privHex, {to, data = '0x', value = 0n}) {
  const from = addressOf(privHex);
  const [nonce, block, prio] = await Promise.all([rpc('eth_getTransactionCount', [from, 'pending']), rpc('eth_getBlockByNumber', ['latest', false]), rpc('eth_maxPriorityFeePerGas').catch(() => '0xf4240')]);
  const est = big(await rpc('eth_estimateGas', [{from, to, data, value: qty(value)}]));
  const gas = est * 13n / 10n + 10000n, maxPriorityFeePerGas = big(prio), maxFeePerGas = big(block.baseFeePerGas) * 2n + maxPriorityFeePerGas;
  const raw = signTx1559({nonce, maxPriorityFeePerGas, maxFeePerGas, gas, to, value, data}, privHex);
  const hash = await rpc('eth_sendRawTransaction', [raw]);
  for (let i = 0; i < 45; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const rc = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (rc) { const feeWei = big(rc.gasUsed) * big(rc.effectiveGasPrice); if (rc.status !== '0x1') { const e = new Error('transaction reverted ' + hash); e.hash = hash; e.feeWei = feeWei; throw e; } return {hash, feeWei}; }
  }
  const e = new Error('not confirmed after 90 s ' + hash); e.hash = hash; throw e;
}
