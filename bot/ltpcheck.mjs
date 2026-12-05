// ltp-cosign (Dec 5): Jupiter Trigger V2 limit orders are 3-signer transactions: our wallet (fee payer), the Jupiter
// vault (custodial, signs on Jupiter's side) and a Jupiter order signer. The bot signs ONLY its own slot, after this check
// proves the transaction can do nothing with our wallet except:
//   - pay the network fee and small refundable rent (new accounts), and
//   - (deposit) move EXACTLY the order amount of THIS coin out of our coin account, once.
// Facts from the Dec 5 14:02 UTC build-only probe: ComputeBudget x2, ATA create x2 (payer = bot), System
// CreateAccountWithSeed (funder = bot, base = vault), Token InitializeAccount3, Token TransferChecked (authority = bot).
// Pure function: tx = {keys: [base58...], nSig, luts: n, ix: [{prog, acc: [base58...], data: Buffer}]}.
export const LTPC_VERSION = 'ltp-cosign-v1';
const CB = 'ComputeBudget111111111111111111111111111111', SYS = '11111111111111111111111111111111',
  ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', TOK = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', T22 = 'TokenzQdBNbLqP7VEhdkAS6EPFLC1PYXNpq6Yz4ivw7';
export const LTPC_MAX_RENT = 7e6;      // lamports of account deposits (rent) the bot may fund in one transaction (0.007 SOL; probe worst case 0.0061)
export const LTPC_MAX_FEE = 400000;    // lamports of priority fee (same cap as swaps)

export function ltpCheck(tx, wallet, {kind = 'deposit', mint = null, raw = null} = {}) {
  const no = w => ({ok: false, why: w});
  if (tx.keys[0] !== wallet) return no('fee payer is not the bot wallet');
  if (!(tx.nSig >= 1 && tx.nSig <= 3)) return no(tx.nSig + ' signers (max 3)');
  if (tx.keys.slice(1, tx.nSig).includes(wallet)) return no('bot wallet in two signer slots');
  if (tx.luts) return no('uses address lookup tables (accounts not checkable)');
  let rent = 0, cuPrice = 0, cuLimit = 1400000, ataN = 0, botTransfers = 0; const closes = []; // [account, rent goes to] for the owner's 'where does the deposit go' question
  for (const ix of tx.ix) {
    const d = ix.data, a = ix.acc, t = d.length ? d[0] : null;
    if (ix.prog === CB) { if (t === 3) cuPrice = Number(d.readBigUInt64LE(1)); else if (t === 2) cuLimit = d.readUInt32LE(1); else if (t !== 1) return no('unknown compute-budget step'); continue; }
    if (ix.prog === ATA) { if (!(d.length === 0 || t === 0 || t === 1)) return no('unknown token-account step'); if (++ataN > 2) return no('more than 2 new token accounts'); if (a[0] === wallet) rent += 2.04e6; continue; }
    if (ix.prog === SYS) {
      const st = d.readUInt32LE(0);
      if (st === 0) { if (a[0] === wallet) rent += Number(d.readBigUInt64LE(4)); continue; } // CreateAccount
      if (st === 3) { // CreateAccountWithSeed: type, base(32), seed len(u64), seed, lamports(u64), space(u64), owner(32)
        const sl = Number(d.readBigUInt64LE(36)); if (a[0] === wallet) rent += Number(d.readBigUInt64LE(44 + sl)); continue; }
      if (st === 2) { if (a[0] === wallet) return no('sends plain SOL from the bot wallet'); continue; }
      return no('unknown system step ' + st);
    }
    if (ix.prog === TOK || ix.prog === T22) {
      if (t === 1 || t === 16 || t === 18 || t === 17) continue; // initialize account (1/16/18), sync native (17)
      if (t === 12 || t === 3) { // TransferChecked: src, mint, dst, authority ... / Transfer: src, dst, authority
        const auth = t === 12 ? a[3] : a[2];
        if (auth !== wallet) continue; // someone else's coins (e.g. the vault returning ours on a cancel)
        if (kind !== 'deposit') return no('moves coins out of the bot wallet on a ' + kind);
        if (t !== 12) return no('unchecked token transfer from the bot wallet');
        if (a[1] !== mint) return no('moves a different coin (' + String(a[1]).slice(0, 8) + '…)');
        const amt = d.readBigUInt64LE(1);
        if (raw == null || amt !== BigInt(raw)) return no('moves ' + amt + ' instead of the order amount ' + raw);
        if (++botTransfers > 1) return no('more than one coin transfer from the bot wallet');
        continue;
      }
      if (t === 9) closes.push([a[0], a[1], a[1] === wallet ? 'bot' : 'not bot']);
      if (t === 9) { if (a[2] === wallet && a[1] !== wallet) return no('closes a bot account into someone else'); continue; } // CloseAccount: acc, dest, authority
      return no('token step ' + t + ' not allowed');
    }
    return no('calls an unknown program ' + String(ix.prog).slice(0, 8) + '…');
  }
  if (kind === 'deposit' && botTransfers !== 1) return no('no coin transfer of the order amount');
  if (rent > LTPC_MAX_RENT) return no('bot would fund ' + (rent / 1e9).toFixed(4) + ' SOL of new accounts (max ' + LTPC_MAX_RENT / 1e9 + ')');
  if (Math.ceil(cuPrice * cuLimit / 1e6) > LTPC_MAX_FEE) return no('priority fee over the cap');
  return {ok: true, rent, closes, fee: Math.ceil(cuPrice * cuLimit / 1e6)};
}
