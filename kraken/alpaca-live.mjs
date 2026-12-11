// REAL-MONEY stock trading on Alpaca. OFF unless ALL of these are true:
//   STOCK_LIVE=on in Render, the key works on the LIVE address (api.alpaca.markets), the account is ACTIVE and not blocked.
// Owner Dec 10 12:34 PM CT: the real account must use EXACTLY the rules of the paper stock bot he watches (Stock FOMO,
// Dec 9 + Dec 10 memecoin rules). So this module makes NO decisions of its own: it copies the paper bot's buys, adds and
// sales one for one, scaled to the real account:
//   real buy $ = real equity x (paper buy $ / paper equity), never more than the real CASH (no margin).
//   (While the "max 2 open trades until midnight CT" rule is on, that is half of the free cash per buy, same as paper.)
//   real sale = same share of the real position the paper bot sold (whole position, or the add-on lot's share).
// Safety rails (extra, real money only):
//   STOCK_KILL=on        -> no new buys or adds (sales still copy).
//   STOCK_DAILY_LOSS_USD -> once today's (CT) realized + open loss reaches this, no new buys until tomorrow (default 10).
//   Hard stop: if a real position is ever 25%+ under its real fill (the paper rule's stop), it sells even if the paper
//   bot missed it (checked every 15 s).
//   Every order is a LIMIT order (Alpaca allows only limits outside regular hours): buys at ask +0.2%, sells at bid -0.5%.
const LIVE_URL = 'https://api.alpaca.markets';
const DATA = 'https://data.alpaca.markets';
const now = () => Date.now();
const r2 = x => Math.round(x * 100) / 100;
const px = x => x >= 1 ? Math.round(x * 100) / 100 : Math.round(x * 10000) / 10000;     // Alpaca price ticks: 1c over $1, 0.01c under
const ctDay = (t = now()) => new Date(t).toLocaleDateString('en-US', {timeZone: 'America/Chicago'});

export function makeLive({getS, say, save, session, onTp = () => {}}) {
  const on = () => process.env.STOCK_LIVE === 'on';
  const kill = () => process.env.STOCK_KILL === 'on';
  const maxLoss = () => Math.max(1, Number(process.env.STOCK_DAILY_LOSS_USD || 10));
  const HARD_STOP = 0.25;
  const st = {tpLock: new Set(), acct: null, acctAt: 0, keyLive: null, note: '', quotes: {}, assets: {}, busy: new Set(), apos: {}, aposAt: 0};
  const L = () => (getS().live ||= {pos: {}, closed: [], day: {date: ctDay(), realized: 0}});
  const hdr = () => ({'APCA-API-KEY-ID': (process.env.ALPACA_KEY || '').trim(), 'APCA-API-SECRET-KEY': (process.env.ALPACA_SECRET || '').trim(), 'content-type': 'application/json'});
  async function req(method, url, body) {
    const res = await fetch(url, {method, headers: hdr(), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000)});
    const txt = await res.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (!res.ok) throw new Error(`Alpaca ${res.status}: ${(j && j.message) || txt.slice(0, 120)}`);
    return j;
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Account check on the LIVE address (read only). Runs even when STOCK_LIVE is off, so we can report funding.
  async function account(force) {
    if (!force && now() - st.acctAt < 60e3 && st.acct) return st.acct;
    try { st.acct = await req('GET', LIVE_URL + '/v2/account'); st.acctAt = now(); if (st.keyLive !== true) say(`Alpaca LIVE account: ${st.acct.status}, cash $${r2(+st.acct.cash)}, equity $${r2(+st.acct.equity)}${st.acct.trading_blocked ? ', TRADING BLOCKED' : ''}`); st.keyLive = true;
      const sig = `${r2(+st.acct.cash)}|${r2(+st.acct.buying_power)}|${st.acct.status}`; if (st.lastSig && st.lastSig !== sig) say(`Alpaca LIVE account changed: cash $${r2(+st.acct.cash)}, buying power $${r2(+st.acct.buying_power)}, equity $${r2(+st.acct.equity)}, ${st.acct.status}`); st.lastSig = sig; }
    catch (e) { if (st.keyLive !== false) say('Alpaca LIVE address refused this key (' + e.message + '). Live stock trading cannot run with it.'); st.keyLive = false; st.acct = null; }
    return st.acct;
  }
  function today() { const l = L(); if (l.day.date !== ctDay()) l.day = {date: ctDay(), realized: 0}; return l.day; }
  function openPnl() { let u = 0; for (const p of Object.values(L().pos)) { const b = st.quotes[p.base]; if (b) u += p.qty * b - p.cost; } return u; }
  function whyNoBuy() {
    if (!on()) return 'STOCK_LIVE is off';
    if (kill()) return 'kill switch on';
    if (!st.acct) return 'live account not readable';
    if (st.acct.status !== 'ACTIVE' || st.acct.trading_blocked || st.acct.account_blocked) return 'account not active';
    if (!(+st.acct.cash > 1)) return 'no cash in the real account';
    const d = today(); if (d.realized + Math.min(0, openPnl()) <= -maxLoss()) return `daily loss limit $${maxLoss()} reached`;
    return '';
  }
  async function asset(sym) { if (!st.assets[sym] || now() - st.assets[sym].t > 6 * 3600e3) st.assets[sym] = {t: now(), a: await req('GET', LIVE_URL + '/v2/assets/' + sym)}; return st.assets[sym].a; }
  const fracOk = (as, sess, price = 1) => price >= 1 && as.fractionable && (sess === 'regular' || (as.attributes || []).includes('fractional_eh_enabled'));
  const roundQty = (q, frac) => frac ? Math.floor(q * 1e6) / 1e6 : Math.floor(q);

  // Place a limit order and wait up to `wait` ms for it to fill; cancel what's left. Returns {qty, avg}.
  async function order(sym, side, qty, limit, sess, wait) {
    // An order left open by an earlier copy of the bot (restart during a sale) holds the shares: cancel it first.
    if (side === 'sell') { try { const ex = await req('GET', LIVE_URL + '/v2/orders?status=open&symbols=' + sym); for (const o of ex || []) { await req('DELETE', LIVE_URL + '/v2/orders/' + o.id); say(`LIVE canceled an old open ${o.side} order ${sym} (limit $${o.limit_price})`); } if ((ex || []).length) await sleep(1500); } catch (e) {} }
    const body = {symbol: sym, side, type: 'limit', time_in_force: 'day', qty: String(Number((+qty).toFixed(6))), limit_price: String(limit), extended_hours: sess !== 'regular'};
    const o = await req('POST', LIVE_URL + '/v2/orders', body);
    say(`LIVE ${side.toUpperCase()} order ${sym} qty ${body.qty} limit $${limit} (${sess})`);
    let x = o; const end = now() + wait;
    while (now() < end && !['filled', 'canceled', 'expired', 'rejected'].includes(x.status)) { await sleep(3000); x = await req('GET', LIVE_URL + '/v2/orders/' + o.id); }
    if (x.status !== 'filled' && !['canceled', 'expired', 'rejected'].includes(x.status)) { try { await req('DELETE', LIVE_URL + '/v2/orders/' + o.id); await sleep(1500); x = await req('GET', LIVE_URL + '/v2/orders/' + o.id); } catch (e) {} }
    return {qty: +x.filled_qty || 0, avg: +x.filled_avg_price || 0, status: x.status};
  }

  // Paper bot bought (first buy or a step-add). share = paper $ / paper equity at that moment.
  async function onBuy({sym, share, ask, sess, why, add, tgt}) {
    if (!on()) return;
    const l = L(); if (st.busy.has(sym)) return;
    if (add && !l.pos[sym]) return;                                      // no real position to add to
    const a = await account(true); const no = whyNoBuy();
    if (no) { st.note = `skipped ${sym} ${add ? 'add' : 'buy'}: ${no}`; return; }
    st.busy.add(sym);
    try {
      const as = await asset(sym); if (!as.tradable) { st.note = `${sym} not tradable on Alpaca`; return; }
      const usd = Math.min(+a.cash * 0.98, +a.equity * share), limit = px(ask * 1.002), frac = fracOk(as, sess, limit);
      const qty = roundQty(usd / limit, frac);
      if (!(qty > 0) || qty * limit < 1) { st.note = `skipped ${sym}: $${r2(usd)} buys no ${frac ? '' : 'whole '}share`; say(`LIVE ${add ? 'ADD' : 'BUY'} ${sym} skipped: $${r2(usd)} is too small${frac ? '' : ' for a whole share (no fractions in this session)'}`); return; }
      const f = await order(sym, 'buy', qty, limit, sess, 60e3);
      if (!f.qty) { say(`LIVE ${add ? 'ADD' : 'BUY'} ${sym} not filled (${f.status})`); return; }
      const p = l.pos[sym];
      if (p && !(p.adopted && !add)) { p.qty = Math.round((p.qty + f.qty) * 1e6) / 1e6; p.cost += f.qty * f.avg; }
      else {   // Dec 11 fix: the 10-min reconcile adopted AVGX mid-buy, so the fill was added twice (record 2x the real shares)
 l.pos[sym] = {base: sym, entry: f.avg, qty: f.qty, cost: f.qty * f.avg, at: now()};
        // Plan package: half limit sell at the target, only if the target is still 3%+ over the real fill (never a loss).
        if (tgt > 0 && process.env.STK_PKG !== 'off') { if (tgt >= f.avg * 1.03) l.pos[sym].tp = {px: px(tgt), at: now()}; else say(`LIVE ${sym}: target $${tgt} is under +3% from the fill $${f.avg}; no half limit (trail handles it)`); } }
      say(`LIVE ${add ? 'ADD' : 'BUY'} ${sym} filled ${f.qty} @ $${f.avg} = $${r2(f.qty * f.avg)} (${why})`);
      await save();
    } catch (e) { say(`LIVE ${add ? 'add' : 'buy'} error ${sym}: ${e.message}`); }
    finally { st.busy.delete(sym); }
  }

  // Paper bot sold. frac = share of the paper position sold (1 = everything).
  async function onSell({sym, frac, why, bid, sess}) {
    const l = L(), p = l.pos[sym]; if (!p || st.busy.has(sym)) return;
    st.busy.add(sym);
    try {
      for (let i = 0; i < 40 && st.tpLock.has(sym); i++) await sleep(250);
      if (p.tp?.id) await tpCancel(sym, p, frac < 0.999);
      if (!(p.qty > 0) || !l.pos[sym]) return;
      const as = await asset(sym);
      let qty = frac >= 0.999 ? p.qty : roundQty(p.qty * frac, fracOk(as, sess, bid));
      const aq = st.apos[sym]?.qty; if (aq > 0 && now() - st.aposAt < 60e3 && qty > aq) qty = aq;   // never ask to sell more than Alpaca holds
      if (!(qty > 0)) return;
      // Dec 10 fix: the free IEX quote can be stale for thin stocks after hours (CNEY: IEX bid ~$2.56 while the real price was
      // lower, so 20+ sales at $2.55 never filled). Use the lower of the IEX bid and Alpaca's own position price, and step the
      // limit down 1% more on every retry (max 6% under).
      const ap = st.apos[sym]?.price, ref = ap > 0 ? Math.min(bid, ap) : bid, n = p.retry?.n || 0, under = Math.min(0.06, 0.005 + 0.01 * n);
      const f = await order(sym, 'sell', qty, px(ref * (1 - under)), sess, 30e3);
      if (!f.qty) { say(`LIVE SELL ${sym} not filled (${f.status}) at ${px(ref * (1 - under))}: retrying lower in 15-20 s`); p.retry = {why: p.retry?.why || why, at: now(), n: n + 1}; return; }
      const costPart = p.cost * (f.qty / p.qty), got = f.qty * f.avg, pnl = got - costPart;
      p.qty = Math.round((p.qty - f.qty) * 1e6) / 1e6; p.cost -= costPart; today().realized += pnl; delete p.retry;
      l.closed.unshift({base: sym, at: now(), entry: p.entry, exit: f.avg, usdIn: r2(costPart), pnl: r2(pnl), pct: r2(pnl / costPart * 100), why});
      l.closed.length = Math.min(l.closed.length, 200);
      say(`LIVE SELL ${sym} ${f.qty} @ $${f.avg}: ${pnl >= 0 ? '+' : ''}$${r2(pnl)} (${why})`);
      if (p.qty * f.avg < 0.5) delete l.pos[sym];
      await save();
    } catch (e) { say('LIVE sell error ' + sym + ': ' + e.message); }
    finally { st.busy.delete(sym); }
  }

  // Plan package half limit (owner Dec 11 "Yes"): a resting LIMIT sell for half the shares at the plan target. Alpaca day
  // orders end with each session, so it is re-placed when it expires. A fill takes that share off the books (onTp).
  function tpBook(sym, p, fq, avg) {
    const l = L(), costPart = p.cost * Math.min(1, fq / p.qty), pnl = fq * avg - costPart, frac = fq / p.qty;
    p.qty = Math.round((p.qty - fq) * 1e6) / 1e6; p.cost -= costPart; today().realized += pnl;
    l.closed.unshift({base: sym, at: now(), entry: p.entry, exit: avg, usdIn: r2(costPart), pnl: r2(pnl), pct: r2(pnl / costPart * 100), why: 'half at target (limit)'}); l.closed.length = Math.min(l.closed.length, 200);
    say(`LIVE SELL ${sym} ${fq} @ $${avg}: ${pnl >= 0 ? '+' : ''}$${r2(pnl)} (half at target, limit $${p.tp?.px})`);
    try { onTp(sym, frac, avg, 'half at target (limit)'); } catch (e) {}
    if (p.qty * avg < 0.5) delete l.pos[sym];
  }
  async function tpCancel(sym, p, keep) {
    const T = p.tp; T.done = !keep; if (!T.id) return;
    try { await req('DELETE', LIVE_URL + '/v2/orders/' + T.id); } catch (e) {}
    await sleep(1200);
    try { const o = await req('GET', LIVE_URL + '/v2/orders/' + T.id); const fq = +o.filled_qty || 0; if (fq > 0) tpBook(sym, p, fq, +o.filled_avg_price); } catch (e) {}
    T.id = null; await save();
  }
  async function tpTick(sym, p, sess) {
    const T = p.tp; if (!T || T.done || st.busy.has(sym) || p.retry || !on()) return;
    st.tpLock.add(sym);
    try {
      if (T.id) {
        const o = await req('GET', LIVE_URL + '/v2/orders/' + T.id), fq = +o.filled_qty || 0;
        if (!['filled', 'canceled', 'expired', 'rejected'].includes(o.status)) return;
        if (fq > 0) tpBook(sym, p, fq, +o.filled_avg_price);
        T.id = null; if (o.status === 'filled') T.done = true;
        else if (o.status === 'rejected' && (T.fail = (T.fail || 0) + 1) >= 3) { T.done = true; say(`LIVE ${sym}: half limit refused 3 times; giving up on it (trail still works)`); }
        await save(); return;
      }
      const as = await asset(sym), frac = fracOk(as, sess, T.px), q = roundQty(p.qty / 2, frac);
      if (!(q > 0)) { if (!(as.fractionable && T.px >= 1)) { T.done = true; say(`LIVE ${sym}: ${p.qty} share(s) can't be split in half; no half limit (trail handles it)`); } return; }
      const o = await req('POST', LIVE_URL + '/v2/orders', {symbol: sym, side: 'sell', type: 'limit', time_in_force: 'day', qty: String(q), limit_price: String(T.px), extended_hours: sess !== 'regular'});
      T.id = o.id; T.n = (T.n || 0) + 1;
      const msg = `LIVE HALF LIMIT ${sym}: sell ${q} at $${T.px} (+${((T.px / p.entry - 1) * 100).toFixed(1)}% over the fill) placed (${sess})`;
      if (T.n === 1) say(msg); else console.log(msg + ' [re-placed after the session order ended]');
      await save();
    } catch (e) { T.err = e.message; if (!/insufficient|held/i.test(e.message)) console.log(`LIVE ${sym} half limit: ${e.message}`); }
    finally { st.tpLock.delete(sym); }
  }

  // Every 15 s: fresh quotes for real positions; hard stop at -25% under the real fill; retry an unfilled stop sale.
  async function watch() {
    const l = L(); const syms = Object.keys(l.pos);
    const sess = session(); if (!syms.length || sess === 'closed') return;
    try {
      await account(true).catch(() => {});   // owner Dec 11 "data is stale": account every 15 s (was 60 s)
      try { const ps = await req('GET', LIVE_URL + '/v2/positions'); st.apos = {}; for (const x of ps) st.apos[x.symbol] = {price: +x.current_price, pl: +x.unrealized_pl, plpc: +x.unrealized_plpc * 100, qty: +x.qty, avg: +x.avg_entry_price, value: +x.market_value, today: +x.change_today * 100}; st.aposAt = now(); } catch (e) { st.note = 'positions: ' + e.message; }
      for (const sym of syms) if (l.pos[sym]?.tp) await tpTick(sym, l.pos[sym], sess);
      const feed = sess === 'overnight' ? 'overnight' : 'iex';
      const q = await req('GET', `${DATA}/v2/stocks/quotes/latest?feed=${feed}&symbols=` + syms.join(','));
      for (const sym of syms) {
        if (!l.pos[sym]) continue;
        { const p = l.pos[sym], A = st.apos[sym]; if (A && A.qty > 0 && st.aposAt > now() - 20e3 && p.qty > A.qty * 1.001 && now() - (p.at || 0) > 120e3 && !st.busy.has(sym)) {
          say(`LIVE ${sym}: bot record said ${p.qty} shares, Alpaca holds ${A.qty}; record fixed to match Alpaca`); p.cost = A.qty * (A.avg || p.cost / p.qty); p.qty = A.qty; p.entry = A.avg || p.entry; await save(); } }
        if (st.aposAt > now() - 20e3 && !st.apos[sym] && now() - (l.pos[sym].at || 0) > 120e3) { const p = l.pos[sym]; say(`LIVE ${sym}: Alpaca shows no shares any more (an earlier sale order filled); closing the bot's record. Check the Alpaca app for the exact sale price.`); l.closed.unshift({base: sym, at: now(), entry: p.entry, exit: null, usdIn: r2(p.cost), pnl: 0, pct: 0, why: (p.retry?.why || 'sold') + ' (filled by an earlier order; see Alpaca for the price)'}); delete l.pos[sym]; await save(); continue; }
        const x = q.quotes?.[sym]; if (!x || !(+x.bp > 0)) continue;
        const p = l.pos[sym], ap = st.apos[sym]?.price, bid = ap > 0 ? Math.min(+x.bp, ap) : +x.bp; st.quotes[sym] = +x.bp;
        // Owner Dec 11: YXT was sold at -7% because the thin overnight IEX bid read -25%. The trigger now uses Alpaca's own
        // position price when it is fresh (60 s); the IEX bid alone only counts when Alpaca's price is missing.
        const trig = ap > 0 && now() - (st.aposAt || 0) < 60e3 ? ap : +x.bp;
        if (trig <= (p.cost / p.qty) * (1 - HARD_STOP)) await onSell({sym, frac: 1, why: 'hard stop -25% (real account)', bid, sess});
        else if (p.retry && now() - p.retry.at > 15e3) await onSell({sym, frac: 1, why: p.retry.why, bid, sess});
      }
    } catch (e) { st.note = 'watch: ' + e.message; }
  }
  setInterval(watch, 15e3);

  // If the bot's record was lost, adopt real Alpaca positions so they still get the -25% hard stop and copy paper sales.
  async function reconcile() {
    if (!on() || !st.keyLive) return;
    try {
      const ps = await req('GET', LIVE_URL + '/v2/positions'); const l = L();
      for (const x of ps) { if (l.pos[x.symbol] || x.side !== 'long' || st.busy.has(x.symbol)) continue; const e = +x.avg_entry_price; l.pos[x.symbol] = {base: x.symbol, entry: e, qty: +x.qty, cost: +x.cost_basis, at: now(), adopted: true}; say(`LIVE adopted ${x.symbol} (${x.qty} sh) from Alpaca: -25% hard stop, follows the paper bot's sales`); }
    } catch (e) { st.note = 'reconcile: ' + e.message; }
  }
  setInterval(reconcile, 10 * 60e3);

  function view() {
    const l = L(); const a = st.acct;
    return {on: on(), kill: kill(), copiesPaper: true, dailyLossUsd: maxLoss(), hardStopPct: HARD_STOP * 100, keyLive: st.keyLive,
      account: a ? (() => { const fresh = now() - st.aposAt < 30e3, mv = Object.values(st.apos).reduce((x, p) => x + (+p.value || 0), 0);
        return {status: a.status, cash: r2(+a.cash), buyingPower: r2(+a.buying_power), equity: r2(fresh ? +a.cash + mv : +a.equity), alpacaEquity: r2(+a.equity), at: st.acctAt, pricesAt: st.aposAt, blocked: !!(a.trading_blocked || a.account_blocked)}; })() : null,
      today: r2(today().realized), whyNoBuy: whyNoBuy(), note: st.note,
      open: Object.values(l.pos).map(p => { const A = st.apos[p.base];
        if (A && A.price > 0) return {base: p.base, qty: p.qty, entry: A.avg || p.entry, now: A.price, iexBid: st.quotes[p.base] ?? null, usdIn: r2(p.cost), pnl: r2(A.pl), pct: r2(A.plpc), dayPct: r2(A.today), priceAt: st.aposAt, src: 'alpaca', selling: !!p.retry, at: p.at, tp: p.tp ? {px: p.tp.px, live: !!p.tp.id, done: !!p.tp.done} : null};
        const b = st.quotes[p.base] || p.entry; return {base: p.base, qty: p.qty, entry: p.entry, now: b, usdIn: r2(p.cost), pnl: r2(p.qty * b - p.cost), pct: r2((p.qty * b / p.cost - 1) * 100), src: 'iex', selling: !!p.retry, at: p.at}; }),
      closed: l.closed.slice(0, 50)};
  }
  // Plan package: give an open position its half limit later (e.g. a record that was adopted mid-buy).
  function setTp(sym, tgt) { const p = L().pos[sym]; if (!p || p.tp || !(tgt > 0) || process.env.STK_PKG === 'off') return; if (tgt >= (p.cost / p.qty) * 1.03) { p.tp = {px: px(tgt), at: now()}; say(`LIVE ${sym}: half limit target $${px(tgt)} attached to the open position`); } }
  return {account, onBuy, onSell, view, reconcile, setTp};
}
