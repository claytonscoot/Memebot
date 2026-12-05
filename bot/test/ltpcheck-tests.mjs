// Tests for ltp-cosign-v1. The base transaction mirrors the Dec 5 14:02 UTC probe of a real Jupiter deposit.
import {ltpCheck} from '../ltpcheck.mjs';
const BOT = '8uWma3XFEVRWMHwwsHGRYkX5AoCoqz8MRUKRyWN25mra', VAULT = 'G4WLezxXNpmaLGenxirs6qkXLLNnkomFfWBM8r46ofyx', JS = 'trfb53BmkHNeoqaa3REgqnrbwUZqAFYdjTkivkJ6aWg';
const MINT = '8x5VqbHA8D7NkD52uNuS5nnt3PwA8pLD34ymskeSo2Wn', SOL = 'So11111111111111111111111111111111111111112', SRC = 'HLPqbtkWXqAm5WodZhcZunwSmXyDmbaSYaqvzNjnV7eD', NEW = 'DRYsDupT4NLRCUbZzYk9Y2piPHrNWMqnuDJibF5mzezR';
const CB = 'ComputeBudget111111111111111111111111111111', SYS = '11111111111111111111111111111111', ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', TOK = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const RAW = 0x06310902f70n; // any amount
const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const seedIx = lam => { const seed = Buffer.alloc(32, 7); return {prog: SYS, acc: [BOT, NEW, VAULT], data: Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.alloc(32, 1), u64(32), seed, u64(lam), u64(165), Buffer.alloc(32, 2)])}; };
const xfer = (amt, mint = MINT, auth = BOT) => ({prog: TOK, acc: [SRC, mint, NEW, auth, JS], data: Buffer.concat([Buffer.from([12]), u64(amt), Buffer.from([6])])});
const base = () => ({keys: [BOT, VAULT, JS, 'x'], nSig: 3, luts: 0, ix: [
  {prog: CB, acc: [], data: Buffer.from('02905f0100', 'hex')}, {prog: CB, acc: [], data: Buffer.from('03bac80c0000000000', 'hex')},
  {prog: ATA, acc: [BOT, 'w1', BOT, SOL, SYS, TOK], data: Buffer.from([1])}, {prog: ATA, acc: [BOT, 'w2', VAULT, SOL, SYS, TOK], data: Buffer.from([1])},
  seedIx(2039280), {prog: TOK, acc: [NEW, MINT], data: Buffer.concat([Buffer.from([18]), Buffer.alloc(32, 2)])}, xfer(RAW)]});
let pass = 0, fail = 0;
const t = (name, tx, ctx, want) => { const r = ltpCheck(tx, BOT, ctx); const ok = r.ok === want; ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (r.ok ? '' : ' | ' + r.why)); };
const D = {kind: 'deposit', mint: MINT, raw: RAW};
t('real-shape deposit is signed', base(), D, true);
t('wrong amount refused', base(), {...D, raw: RAW + 1n}, false);
t('wrong coin refused', (() => { const x = base(); x.ix[6] = xfer(RAW, 'OtherMint1111'); return x; })(), D, false);
t('two transfers refused', (() => { const x = base(); x.ix.push(xfer(RAW)); return x; })(), D, false);
t('plain SOL from bot refused', (() => { const x = base(); x.ix.push({prog: SYS, acc: [BOT, 'thief'], data: Buffer.concat([Buffer.from([2, 0, 0, 0]), u64(1e6)])}); return x; })(), D, false);
t('big rent refused', (() => { const x = base(); x.ix[4] = seedIx(9e6); return x; })(), D, false);
t('unknown program refused', (() => { const x = base(); x.ix.push({prog: 'Evil111', acc: [BOT], data: Buffer.from([0])}); return x; })(), D, false);
t('approve/set-authority refused', (() => { const x = base(); x.ix.push({prog: TOK, acc: [SRC, 'thief', BOT], data: Buffer.concat([Buffer.from([4]), u64(1)])}); return x; })(), D, false);
t('fee payer not bot refused', (() => { const x = base(); x.keys[0] = VAULT; return x; })(), D, false);
t('lookup tables refused', (() => { const x = base(); x.luts = 1; return x; })(), D, false);
t('huge priority fee refused', (() => { const x = base(); x.ix[1] = {prog: CB, acc: [], data: Buffer.concat([Buffer.from([3]), u64(1e10)])}; return x; })(), D, false);
t('close bot account into stranger refused', (() => { const x = base(); x.ix.push({prog: TOK, acc: [SRC, 'thief', BOT], data: Buffer.from([9])}); return x; })(), D, false);
t('cancel: vault returns coins, bot signs', {keys: [BOT, VAULT], nSig: 2, luts: 0, ix: [{prog: ATA, acc: [BOT, SRC, BOT, MINT, SYS, TOK], data: Buffer.from([1])}, xfer(RAW, MINT, VAULT)]}, {kind: 'cancel'}, true);
t('cancel: moving bot coins refused', {keys: [BOT, VAULT], nSig: 2, luts: 0, ix: [xfer(RAW)]}, {kind: 'cancel'}, false);
console.log(pass + '/' + (pass + fail) + ' passed'); if (fail) process.exit(1);
