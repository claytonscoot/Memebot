// Job 1c (owner, Dec 4): a $10 Jupiter limit take-profit placed right after each live buy of $10 or more.
// "At each buy of $10 or more, place a Jupiter limit sell for $10 worth at +15%, or the whole position if that's smaller.
//  The rest keeps the normal trailing exit. The stop cancels the order first, then market-sells."
// Jupiter Trigger V2 (https://api.jup.ag/trigger/v2). The coins for the order sit in a Jupiter vault until it fills or
// is cancelled. Jupiter's minimum is $10 per order, so the order is sized at $10.30 at the entry price (3% room so a
// small dip between the buy and the order doesn't fall under the minimum).
// Free API key only (owner never pays). This file never sees the wallet key: signing is passed in.
export const LTP_VERSION = 'ltp-v1-2026-12-04';
export const LTP_USD = 10.30, LTP_MIN_BUY = 10, LTP_TP_PCT = 15, LTP_WHOLE_IF = 0.97;

// Pure sizing: what to put in the order. Returns null when the buy is too small (normal exit plan then).
// qtyRaw = coins bought (raw units, BigInt). entry = $ per coin. cost = $ spent.
export function ltpPlan({cost, entry, qtyRaw, dec, tpPct = LTP_TP_PCT, wholeAlways = false}) {
  if (!(cost >= LTP_MIN_BUY) || !(entry > 0) || !(qtyRaw > 0n) || dec == null) return null;
  const want = BigInt(Math.floor(LTP_USD / entry * 10 ** dec));
  const whole = wholeAlways || want >= qtyRaw || Number(want) / Number(qtyRaw) >= LTP_WHOLE_IF; // momentum: the whole position
  const raw = whole ? qtyRaw : want;
  return {raw, whole, trigger: entry * (1 + tpPct / 100), usdAtEntry: Number(raw) / 10 ** dec * entry};
}

const b58 = (() => { const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; return u8 => { let n = 0n; for (const b of u8) n = n * 256n + BigInt(b); let s = ''; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; } for (const b of u8) { if (b) break; s = '1' + s; } return s; }; })();
export const base58 = b58;

// Client. opts: {apiKey, wallet (base58 pubkey), signMessage(Uint8Array) -> Uint8Array(64), signTx(base64) -> base64,
// fetch, now, sleep, log, base}
export function ltpClient(o) {
  const base = o.base || 'https://api.jup.ag/trigger/v2', F = o.fetch || fetch, now = o.now || Date.now;
  const sleep = o.sleep || (ms => new Promise(r => setTimeout(r, ms))), log = o.log || (() => {});
  let tok = null, lastAt = 0, vaultOk = false;
  const stats = {calls: 0, err: 0, limited: 0};
  async function call(path, {method = 'GET', body, auth = true, tries = 3} = {}) {
    for (let i = 0; ; i++) {
      const gap = 1100 - (now() - lastAt); if (gap > 0) await sleep(gap); // free plan: 1 request a second
      lastAt = now(); stats.calls++;
      const h = {'x-api-key': o.apiKey}; if (body) h['content-type'] = 'application/json';
      if (auth) h.authorization = 'Bearer ' + (await token());
      let r; try { r = await F(base + path, {method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000)}); }
      catch (e) { stats.err++; if (i + 1 >= tries) throw new Error('Jupiter limit orders unreachable: ' + e.message); await sleep(1000 * (i + 1)); continue; }
      const txt = await r.text(); let j = null; try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
      if (r.ok) return j;
      if (r.status === 401 && auth && i + 1 < tries) { tok = tok?.refresh ? await refresh().catch(() => null) : null; continue; }
      if (r.status === 429 && i + 1 < Math.max(tries, 5)) { /* free key shared with the swap queue: wait 2-16 s */ stats.limited++; await sleep(2000 * 2 ** i); continue; }
      if (r.status >= 500 && i + 1 < tries) { stats.err++; await sleep(1500 * (i + 1)); continue; }
      stats.err++;
      const err = new Error('Jupiter limit orders ' + r.status + ': ' + String(j?.error || j?.message || txt).slice(0, 160)); err.status = r.status; throw err;
    }
  }
  async function login() {
    const c = await call('/auth/challenge', {method: 'POST', auth: false, body: {walletPubkey: o.wallet, type: 'message'}});
    if (!c?.challenge) throw new Error('Jupiter sign-in: no challenge returned');
    const sig = await o.signMessage(new TextEncoder().encode(c.challenge));
    const v = await call('/auth/verify', {method: 'POST', auth: false, body: {type: 'message', walletPubkey: o.wallet, signature: b58(sig), authMode: 'access_refresh'}});
    if (!v?.accessToken) throw new Error('Jupiter sign-in refused');
    return {access: v.accessToken, refresh: v.refreshToken, exp: expAt(v.expiresAt)};
  }
  async function refresh() { const v = await call('/auth/refresh', {method: 'POST', auth: false, body: {refreshToken: tok.refresh}}); return v?.accessToken ? {access: v.accessToken, refresh: v.refreshToken || tok.refresh, exp: expAt(v.expiresAt)} : null; }
  const expAt = v => { const t = v == null ? NaN : typeof v === 'string' ? Date.parse(v) : v > 1e12 ? v : v * 1000; return Number.isFinite(t) ? t : now() + 14 * 60e3; };
  async function token() {
    if (tok && now() < tok.exp - 60e3) return tok.access;
    if (tok?.refresh) tok = await refresh().catch(() => null);
    if (!tok) tok = await login();
    return tok.access;
  }
  async function vault() {
    if (vaultOk) return;
    try { await call('/vault'); }
    catch (e) { if (e.status !== 404 && e.status !== 400) throw e; try { await call('/vault/register'); } catch (e2) { if (e2.status !== 409) throw e2; } }
    vaultOk = true;
  }
  return {
    stats,
    // Place the take-profit: coin -> SOL when the coin's price is at or above triggerUsd.
    async place({mint, raw, triggerUsd, slippageBps = 300, days = 30, sol = 'So11111111111111111111111111111111111111112'}) {
      await vault();
      const d = await call('/deposit/craft', {method: 'POST', body: {inputMint: mint, outputMint: sol, userAddress: o.wallet, amount: raw.toString(), orderType: 'price', orderSubType: 'single'}});
      if (!d?.transaction || !d?.requestId) throw new Error('Jupiter deposit not prepared');
      if (d.amount != null && String(d.amount) !== raw.toString()) throw new Error('Jupiter deposit amount ' + d.amount + ' differs from the order ' + raw);
      const signed = await o.signTx(d.transaction, {kind: 'deposit', mint, raw});
      let r; try { r = await call('/orders/price', {method: 'POST', tries: 1, body: {orderType: 'single', depositRequestId: d.requestId, depositSignedTx: signed, userPubkey: o.wallet, inputMint: mint, inputAmount: raw.toString(), outputMint: sol, triggerMint: mint, triggerCondition: 'above', triggerPriceUsd: triggerUsd, slippageBps, expiresAt: now() + days * 864e5}}); } catch (e) { if (!(e.status >= 400 && e.status < 500)) e.sent = true; throw e; } // a 4xx means Jupiter refused it; anything else may have gone out
      if (!r?.id) throw new Error('Jupiter accepted no order id');
      return {id: r.id, sig: r.txSignature || null, deposited: r.depositConfirmed ?? null};
    },
    // ltp-probe (owner "Fix Jupiter", Dec 5): ask Jupiter to BUILD a deposit transaction and return it unsigned. Nothing
    // is signed or sent, so no coins move; it shows exactly what Jupiter's 3-signer transaction does.
    async craftOnly({mint, raw, sol = 'So11111111111111111111111111111111111111112'}) {
      await vault();
      const v = await call('/vault').catch(() => null);
      const d = await call('/deposit/craft', {method: 'POST', body: {inputMint: mint, outputMint: sol, userAddress: o.wallet, amount: raw.toString(), orderType: 'price', orderSubType: 'single'}});
      return {tx: d?.transaction || null, vault: v, keys: d ? Object.keys(d) : []};
    },
    // Find an order of this coin (active first, then past).
    async find(mint, id) {
      for (const state of ['active', 'past']) {
        const h = await call('/orders/history?state=' + state + '&mint=' + mint + '&limit=20&offset=0');
        const list = h?.orders || h?.data || (Array.isArray(h) ? h : []);
        const f = id ? list.find(x => x.id === id) : list[0];
        if (f) return f;
      }
      return null;
    },
    async active(mint) { const h = await call('/orders/history?state=active&mint=' + mint + '&limit=20&offset=0'); return h?.orders || h?.data || (Array.isArray(h) ? h : []); },
    // Cancel: Jupiter builds a withdraw transaction, we sign it, Jupiter sends it. Coins go back to the wallet.
    async cancel(id) {
      const c = await call('/orders/price/cancel/' + id, {method: 'POST'});
      if (!c?.transaction || !c?.requestId) throw new Error('Jupiter cancel not prepared');
      const signed = await o.signTx(c.transaction, {kind: 'cancel'});
      const r = await call('/orders/price/confirm-cancel/' + id, {method: 'POST', body: {signedTransaction: signed, cancelRequestId: c.requestId}});
      return {sig: r?.txSignature || null};
    },
  };
}

// Read an order's progress. Returns {state, usedRaw (coins sold so far), outRaw (lamports received), done, left}
export function ltpRead(ord) {
  const st = String(ord?.orderState || ord?.state || '').toLowerCase();
  const init = BigInt(ord?.initialInputAmount ?? 0), rem = ord?.remainingInputAmount != null ? BigInt(ord.remainingInputAmount) : null;
  const used = ord?.inputUsed != null ? BigInt(ord.inputUsed) : rem != null ? init - rem : 0n;
  const out = BigInt(ord?.outputAmount ?? 0);
  const open = ['pending', 'open', 'executing'].includes(st);
  return {state: st, usedRaw: used, outRaw: out, open, filled: st === 'filled', left: rem ?? (init - used), needsWithdraw: !open && st !== 'filled' && (rem ?? init - used) > 0n};
}
