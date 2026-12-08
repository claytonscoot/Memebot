// REAL-MONEY stock trading on Alpaca (built Dec 7 2026 at the owner's request). OFF unless ALL of these are true:
//   STOCK_LIVE=on in Render, the key works on the LIVE address (api.alpaca.markets), the account is ACTIVE and not blocked.
// Safety rails:
//   STOCK_KILL=on        -> no new buys (open trades keep their stops and targets).
//   STOCK_TRADE_PCT      -> each buy = this % of account equity (default 10), never more than the account's CASH (no margin).
//   STOCK_DAILY_LOSS_USD -> once today's (CT) realized + open loss reaches this, no new buys until tomorrow (default 10).
//   Same rules as the paper side: stop under the 2h low capped at -10%, a third at +2R, rest trails 2.5 x ATR(1h),
//   floor entry +1.5% after the first sale, stops never widened, no averaging down, no time exits.
//   Every order is a LIMIT order (Alpaca allows only limits outside regular hours): buys at ask +0.2%, sells at bid -0.5%.
//   Stops are watched by the bot every 15 s (Alpaca's own stop orders don't work outside regular hours).
const LIVE_URL = 'https://api.alpaca.markets';
const DATA = 'https://data.alpaca.markets';
const now = () => Date.now();
const r2 = x => Math.round(x * 100) / 100;
const ctDay = (t = now()) => new Date(t).toLocaleDateString('en-US', {timeZone: 'America/Chicago'});

export function makeLive({getS, say, save, session}) {
  const on = () => process.env.STOCK_LIVE === 'on';
  const kill = () => process.env.STOCK_KILL === 'on';
  const pct = () => Math.min(50, Math.max(1, Number(process.env.STOCK_TRADE_PCT || 10)));
  const maxLoss = () => Math.max(1, Number(process.env.STOCK_DAILY_LOSS_USD || 10));
  const st = {acct: null, acctAt: 0, keyLive: null, note: '', quotes: {}, assets: {}, busy: new Set()};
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
  async function account() {
    if (now() - st.acctAt < 60e3 && st.acct) return st.acct;
    try { st.acct = await req('GET', LIVE_URL + '/v2/account'); st.acctAt = now(); if (st.keyLive !== true) say(`Alpaca LIVE account: ${st.acct.status}, cash $${r2(+st.acct.cash)}, equity $${r2(+st.acct.equity)}${st.acct.trading_blocked ? ', TRADING BLOCKED' : ''}`); st.keyLive = true; }
    catch (e) { if (st.keyLive !== false) say('Alpaca LIVE address refused this key (' + e.message + '). Live stock trading cannot run with it.'); st.keyLive = false; st.acct = null; }
    return st.acct;
  }
  function today() { const l = L(); if (l.day.date !== ctDay()) l.day = {date: ctDay(), realized: 0}; return l.day; }
  function openPnl(ticks) { let u = 0; for (const [k, p] of Object.entries(L().pos)) { const b = ticks[k]?.bid; if (b) u += p.qty * b - p.cost; } return u; }
  function whyNoBuy(ticks) {
    if (!on()) return 'STOCK_LIVE is off';
    if (kill()) return 'kill switch on';
    if (!st.acct) return 'live account not readable';
    if (st.acct.status !== 'ACTIVE' || st.acct.trading_blocked || st.acct.account_blocked) return 'account not active';
    const d = today(); if (d.realized + Math.min(0, openPnl(ticks)) <= -maxLoss()) return `daily loss limit $${maxLoss()} reached`;
    return '';
  }
  async function asset(sym) { if (!st.assets[sym]) st.assets[sym] = await req('GET', LIVE_URL + '/v2/assets/' + sym); return st.assets[sym]; }

  // Place a limit order and wait up to `wait` ms for it to fill; cancel what's left. Returns {qty, avg}.
  async function order(sym, side, qty, limit, sess, wait) {
    const body = {symbol: sym, side, type: 'limit', time_in_force: 'day', qty: String(Number((+qty).toFixed(9))), limit_price: String(limit), extended_hours: sess !== 'regular'};
    const o = await req('POST', LIVE_URL + '/v2/orders', body);
    say(`LIVE ${side.toUpperCase()} order ${sym} qty ${qty} limit $${limit} (${sess})`);
    let x = o; const end = now() + wait;
    while (now() < end && !['filled', 'canceled', 'expired', 'rejected'].includes(x.status)) { await sleep(3000); x = await req('GET', LIVE_URL + '/v2/orders/' + o.id); }
    if (x.status !== 'filled' && !['canceled', 'expired', 'rejected'].includes(x.status)) { try { await req('DELETE', LIVE_URL + '/v2/orders/' + o.id); await sleep(1500); x = await req('GET', LIVE_URL + '/v2/orders/' + o.id); } catch (e) {} }
    return {qty: +x.filled_qty || 0, avg: +x.filled_avg_price || 0, status: x.status};
  }

  async function onSignal({sym, key, sg, sess, tick, ticks}) {
    if (!on()) return;
    const l = L(); if (l.pos[key] || st.busy.has(key)) return;
    if (l.pos[key + ':last'] === sg.candleT) return;
    const a = await account(); const why = whyNoBuy(ticks);
    if (why) { st.note = `skipped ${sym} buy: ${why}`; return; }
    st.busy.add(key);
    try {
      const as = await asset(sym); if (!as.tradable) { st.note = `${sym} not tradable`; return; }
      const usd = Math.min(+a.cash * 0.98, +a.equity * pct() / 100);
      const limit = r2(tick.ask * 1.002);
      let qty = as.fractionable ? Math.floor(usd / limit * 1e6) / 1e6 : Math.floor(usd / limit);
      if (qty * limit < 1) { st.note = `skipped ${sym}: $${r2(usd)} is too small`; return; }
      const f = await order(sym, 'buy', qty, limit, sess, 60e3);
      if (!f.qty) { say(`LIVE BUY ${sym} not filled (${f.status})`); return; }
      let stop = sg.lo * 0.997; stop = Math.max(stop, f.avg * 0.90); stop = Math.min(stop, f.avg * 0.99);
      const R = f.avg - stop;
      l.pos[key] = {base: sym, entry: f.avg, qty: f.qty, cost: f.qty * f.avg, stop, tp1: f.avg + 2 * R, tp1Done: false, high: f.avg, a1: sg.a1, at: now(), candleT: sg.candleT};
      say(`LIVE BUY ${sym} filled ${f.qty} @ $${f.avg} = $${r2(f.qty * f.avg)} (stop ${(stop / f.avg * 100 - 100).toFixed(1)}%)`);
      await save();
    } catch (e) { say('LIVE buy error ' + sym + ': ' + e.message); }
    finally { st.busy.delete(key); }
  }

  async function sell(key, frac, why, sess, bid) {
    const l = L(), p = l.pos[key]; if (!p || st.busy.has(key)) return;
    st.busy.add(key);
    try {
      const as = await asset(p.base);
      let qty = frac >= 1 ? p.qty : (as.fractionable ? Math.floor(p.qty * frac * 1e6) / 1e6 : Math.floor(p.qty * frac));
      if (qty <= 0) { if (frac < 1) p.tp1Done = true; return; }
      const f = await order(p.base, 'sell', qty, r2(bid * 0.995), sess, 30e3);
      if (!f.qty) { say(`LIVE SELL ${p.base} not filled (${f.status}), will retry`); return; }
      const costPart = p.cost * (f.qty / p.qty), got = f.qty * f.avg, pnl = got - costPart;
      p.qty = Math.round((p.qty - f.qty) * 1e9) / 1e9; p.cost -= costPart; today().realized += pnl;
      l.closed.unshift({base: p.base, at: now(), entry: p.entry, exit: f.avg, usdIn: r2(costPart), pnl: r2(pnl), pct: r2(pnl / costPart * 100), why});
      l.closed.length = Math.min(l.closed.length, 200);
      say(`LIVE SELL ${p.base} ${f.qty} @ $${f.avg}: ${pnl >= 0 ? '+' : ''}$${r2(pnl)} (${why})`);
      if (p.qty * f.avg < 0.5) { l.pos[key + ':last'] = p.candleT; delete l.pos[key]; }
      await save();
    } catch (e) { say('LIVE sell error ' + p.base + ': ' + e.message); }
    finally { st.busy.delete(key); }
  }

  // Stops and targets for real positions: every 15 s, fresh quotes for held stocks only.
  async function watch() {
    const l = L(); const keys = Object.keys(l.pos).filter(k => !k.endsWith(':last'));
    const sess = session(); if (!keys.length || sess === 'closed') return;
    try {
      const feed = sess === 'overnight' ? 'overnight' : 'iex';
      const q = await req('GET', `${DATA}/v2/stocks/quotes/latest?feed=${feed}&symbols=` + keys.map(k => k.slice(4)).join(','));
      for (const k of keys) {
        const x = q.quotes?.[k.slice(4)]; if (!x || !(+x.bp > 0)) continue;
        const p = l.pos[k], bid = +x.bp; st.quotes[k] = bid; p.high = Math.max(p.high, bid);
        if (!p.tp1Done && bid >= p.tp1) { await sell(k, 1 / 3, 'first target +2R', sess, bid); if (l.pos[k]) { p.tp1Done = true; p.stop = Math.max(p.stop, p.entry * 1.015); } }
        if (l.pos[k] && p.tp1Done) p.stop = Math.max(p.stop, p.high - 2.5 * p.a1, p.entry * 1.015);
        if (l.pos[k] && bid <= p.stop) await sell(k, 1, p.tp1Done ? 'trailing stop' : 'stop', sess, bid);
      }
    } catch (e) { st.note = 'watch: ' + e.message; }
  }
  setInterval(watch, 15e3);

  // If the bot's record was lost, adopt real Alpaca positions so they still get a stop.
  async function reconcile() {
    if (!on() || !st.keyLive) return;
    try {
      const ps = await req('GET', LIVE_URL + '/v2/positions'); const l = L();
      for (const x of ps) { const key = 'STK:' + x.symbol; if (l.pos[key] || x.side !== 'long') continue; const e = +x.avg_entry_price; l.pos[key] = {base: x.symbol, entry: e, qty: +x.qty, cost: +x.cost_basis, stop: e * 0.90, tp1: e * 1.2, tp1Done: false, high: e, a1: e * 0.02, at: now(), adopted: true}; say(`LIVE adopted ${x.symbol} (${x.qty} sh) from Alpaca with a -10% stop`); }
    } catch (e) { st.note = 'reconcile: ' + e.message; }
  }
  setInterval(reconcile, 10 * 60e3);

  function view(ticks) {
    const l = L(); const a = st.acct;
    return {on: on(), kill: kill(), tradePct: pct(), dailyLossUsd: maxLoss(), keyLive: st.keyLive,
      account: a ? {status: a.status, cash: r2(+a.cash), equity: r2(+a.equity), blocked: !!(a.trading_blocked || a.account_blocked)} : null,
      today: r2(today().realized), whyNoBuy: whyNoBuy(ticks), note: st.note,
      open: Object.entries(l.pos).filter(([k]) => !k.endsWith(':last')).map(([k, p]) => { const b = st.quotes[k] || ticks[k]?.bid || p.entry; return {base: p.base, qty: p.qty, entry: p.entry, now: b, usdIn: r2(p.cost), pnl: r2(p.qty * b - p.cost), pct: r2((p.qty * b / p.cost - 1) * 100), stop: p.stop, stopPct: r2((p.stop / p.entry - 1) * 100), tp1: p.tp1Done ? null : p.tp1, at: p.at}; }),
      closed: l.closed.slice(0, 50)};
  }
  return {account, onSignal, view, reconcile};
}
