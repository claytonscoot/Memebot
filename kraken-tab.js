// Kraken tab (Dec 7 2026). Display only. Reads the separate free Kraken paper service; never touches the Solana bots.
(function () {
  const KR = 'https://kraken-paper-bot-qmn0.onrender.com/state';
  const g = id => document.getElementById(id);
  const e = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
  const usd = x => x == null ? '–' : (x < 0 ? '−$' : '$') + Math.abs(x).toFixed(2);
  const sgn = x => x == null ? '–' : (x >= 0 ? '+' : '−') + '$' + Math.abs(x).toFixed(2);
  const px = x => x == null ? '–' : '$' + (x >= 100 ? x.toLocaleString(undefined, {maximumFractionDigits: 2}) : x >= 1 ? x.toFixed(3) : x.toPrecision(4));
  const ct = t => new Date(t).toLocaleString('en-US', {timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
  const cls = x => x >= 0 ? 'up' : 'dn';
  const CHEV = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 10l4 4 4-4"/></svg>';
  const pct = x => x == null ? '' : `<span class="sub ${cls(x)}">${x >= 0 ? '+' : ''}${(+x).toFixed(1)}%</span>`;
  const row = (k, l, r, more) => `<details class="row" data-k="${e(k)}"><summary><div class="l">${l}</div><div class="r">${r}</div>${CHEV}</summary><div class="more" style="padding:4px 14px 12px">${more}</div></details>`;
  const keepOpen = (id, html) => { const box = g(id); if (!box) return; const open = new Set([...box.querySelectorAll('details[open]')].map(d => d.dataset.k)); box.innerHTML = html; for (const d of box.querySelectorAll('details')) if (open.has(d.dataset.k)) d.open = true; };
  const RULES = 'Trades the real Alpaca account directly (no paper bot). After hours it also checks the most-traded stocks that have a live price. Finds stocks up 5%+ today ($0.10 and up, penny stocks OK) that are still rising; buys at confidence 70+ (the stock’s own momentum, trend, volume and spread; the overall market is not counted). Size grows with confidence: 70 = 10% of the account, 80 = 20%, 90 = 60%, 100 = everything (never more than the cash). It buys right at the signal, with a limit just above the ask. Stop −25%; once up +4% it never sells under +3% and trails under the best price; keeps half the best gain after +10%; adds $10 at every +15%; sells when confidence stays under 60 (bought at 70–79) or under 70 (bought at 80+); a winning sale needs $1+; after a loss, 6 h pause on that stock. Real money: no new buys after a $10 loss in a day. Trades 24/5 (Sun 7 PM – Fri 7 PM CT).';
  let busy = false, lastOk = 0, lastPx = null;
  // Owner Dec 10 8:49 PM CT: open trades look like a stock app: ticker + company name, big live price, Today and After-hours
  // change, a price chart (dashed = our buy price, red dotted = stop), then the bot's own numbers. Tap for the details.
  const chg = (d, base, label) => { if (d == null || !base) return ''; const c = d >= 0 ? 'up' : 'dn'; return `<div class="${c}" style="font-size:15px;font-weight:600;margin-top:2px">${d >= 0 ? '▲' : '▼'} $${Math.abs(d) >= 1 ? Math.abs(d).toFixed(2) : Math.abs(d).toFixed(3)} (${(Math.abs(d) / base * 100).toFixed(2)}%) <span style="color:inherit;opacity:.75;font-weight:400">${label}</span></div>`; };
  function miniChart(pts, entry, stop, up) {
    if (!pts || pts.length < 2) return '<div class="sub" style="padding:6px 0">Chart: collecting prices…</div>';
    const W = 340, H = 140, T = 6, B = 6, vals = pts.map(q => q[1]).concat([entry]), lo0 = Math.min(...vals), hi0 = Math.max(...vals), pad = (hi0 - lo0) * 0.06 || hi0 * 0.01, lo = lo0 - pad, hi = hi0 + pad;
    const t0 = pts[0][0], t1 = pts[pts.length - 1][0], x = t => (t - t0) / Math.max(1, t1 - t0) * W, y = v => T + (hi - v) / Math.max(1e-9, hi - lo) * (H - T - B);
    const line = pts.map((q, i) => (i ? 'L' : 'M') + x(q[0]).toFixed(1) + ' ' + y(q[1]).toFixed(1)).join(' '), col = up ? 'var(--up)' : 'var(--dn)';
    const st = stop && stop > lo && stop < hi ? `<line x1="0" x2="${W}" y1="${y(stop).toFixed(1)}" y2="${y(stop).toFixed(1)}" stroke="var(--dn)" stroke-dasharray="2 3" stroke-width="1"/>` : '';
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;margin:8px 0 2px" role="img" aria-label="Price chart"><line x1="0" x2="${W}" y1="${y(entry).toFixed(1)}" y2="${y(entry).toFixed(1)}" stroke="currentColor" opacity=".45" stroke-dasharray="4 3" stroke-width="1"/>${st}<path d="${line}" stroke="${col}" fill="none" stroke-width="1.8"/><circle cx="${x(t1).toFixed(1)}" cy="${y(pts[pts.length - 1][1]).toFixed(1)}" r="3" fill="${col}"/></svg><div class="sub" style="font-size:12px">Since ${ct(t0)} CT · dashed = bought ${px(entry)}${st ? ' · red dots = stop ' + px(stop) : ''}</div>`;
  }
  function stockCard(p, pp, C, sess, _l, _r, more) {
    const reg = /regular/.test(sess || ''), now = p.now, prev = C.prevClose, close = C.dayClose;
    const today = reg ? (prev ? now - prev : null) : (close && prev ? close - prev : null), after = !reg && close ? now - close : null;
    const ahLabel = /overnight/.test(sess || '') ? 'Overnight' : /pre/.test(sess || '') ? 'Pre-market' : 'After-hours';
    const stopPx = pp ? p.entry * (1 - pp.stopPct / 100) : null;
    const pts = (C.chart || []).slice(); if (now && pts.length) pts.push([Date.now(), now]);
    const k = 'o' + p.base, open = '';
    const row = `<summary><div class="sym"><div class="dot">${e((C.name || p.base)[0])}</div><div style="min-width:0"><div style="font-size:16px">${e(p.base)}${p.selling ? ' <span class="dn" style="font-size:11px;font-weight:700">SELLING</span>' : ''}</div><div class="nm">${e(C.name || '')}</div></div></div>`
      + `<div style="text-align:right"><div>${(p.usdIn + p.pnl).toFixed(2)}</div><div class="nm" style="max-width:none">${+(+p.qty).toFixed(4)}</div></div>`
      + `<div style="text-align:right" class="${cls(p.pnl)}"><div>${p.pnl >= 0 ? '+' : '−'}${Math.abs(p.pnl).toFixed(2)}</div><div>${p.pct >= 0 ? '+' : '−'}${Math.abs(p.pct).toFixed(2)}%</div></div></summary>`;
    return `<details data-k="${e(k)}"${open}>${row}<div class="card">`
      + `<div><b style="font-size:13px;letter-spacing:.04em">${e(p.base)}</b><div style="font-size:19px;font-weight:700;line-height:1.2;margin-top:2px">${e(C.name || p.base)}</div></div>`
      + `<div style="font-size:34px;font-weight:700;margin-top:4px">${px(now)}</div>`
      + chg(today, prev, 'Today') + chg(after, close, ahLabel)
      + miniChart(pts, p.entry, stopPx, now >= p.entry)
      + `<div style="display:flex;justify-content:space-between;margin-top:8px;padding-top:8px;border-top:1px solid var(--rule)"><div class="sub money">Your trade: ${usd(p.usdIn)} in → ${usd(p.usdIn + p.pnl)} now<br>${p.qty} sh · bought ${px(p.entry)}${pp ? ' · confidence ' + (pp.conf ?? '–') : ''}</div><div style="text-align:right"><b class="${cls(p.pnl)}" style="font-size:18px;display:block">${sgn(p.pnl)}</b>${pct(p.pct)}</div></div>`
      + `<div class="sub" style="margin-top:8px">${more}</div></div></details>`;
  }
  const DEPOSIT = 100, DEP_AT = Date.parse('2026-12-10T18:47:00Z');   // owner's $100 ACH deposit; real trading on 12:47 PM CT Dec 10
  const agoTxt = ms => ms < 90e3 ? Math.round(ms / 1000) + ' sec ago' : Math.round(ms / 60e3) + ' min ago';
  setInterval(() => { const a = g('sfAgo'); if (a && lastOk) a.innerHTML = `Updated ${agoTxt(Date.now() - lastOk)}${lastPx ? ' · last price ' + agoTxt(Date.now() - lastPx) : ''}${Date.now() - lastOk > 150e3 ? ' <span class="dn">(not refreshing; pull down to reload)</span>' : ''}`; }, 1000);
  // Account value line: $100 deposit, then each real sale, then now (the real account keeps no minute-by-minute history yet).
  function drawChart(eqNow, RC) {
    const box = g('sfChart'); if (!box) return;
    let v = DEPOSIT; const pts = [[DEP_AT, v]];
    for (const c of [...RC].sort((a, b) => a.at - b.at)) { v += c.pnl; pts.push([c.at, v]); }
    pts.push([Date.now(), eqNow]);
    const vals = pts.map(p => p[1]).concat([DEPOSIT]), lo0 = Math.min(...vals), hi0 = Math.max(...vals), pad = Math.max(1, (hi0 - lo0) * 0.1), lo = lo0 - pad, hi = hi0 + pad;
    const W = 340, H = 130, L = 34, R = 8, T = 10, B = 18, t0 = DEP_AT, t1 = Date.now();
    const x = t => L + (t - t0) / Math.max(1, t1 - t0) * (W - L - R), y = q => T + (hi - q) / Math.max(1e-9, hi - lo) * (H - T - B);
    const line = pts.map((p, i) => (i ? 'L' : 'M') + x(p[0]).toFixed(1) + ' ' + y(p[1]).toFixed(1)).join(' ');
    let grid = ''; for (let i = 0; i < 3; i++) { const q = lo + (hi - lo) * (i + 0.5) / 3, yy = y(q).toFixed(1); grid += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="var(--rule)" stroke-width=".6"/><text x="${L - 4}" y="${(+yy + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="currentColor" opacity=".6">$${q.toFixed(0)}</text>`; }
    const col = eqNow >= DEPOSIT ? 'var(--up)' : 'var(--dn)';
    box.hidden = false;
    box.innerHTML = `<div class="sub" style="font-size:13px;margin-bottom:4px">Account value since the deposit (dashed = $${DEPOSIT} put in)</div><svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Account value chart">${grid}<path d="M${x(t0)} ${y(DEPOSIT).toFixed(1)} L${x(t1)} ${y(DEPOSIT).toFixed(1)}" stroke="currentColor" opacity=".5" stroke-dasharray="4 3" fill="none" stroke-width="1"/><path d="${line}" stroke="${col}" fill="none" stroke-width="2"/><circle cx="${x(t1).toFixed(1)}" cy="${y(eqNow).toFixed(1)}" r="3" fill="${col}"/><text x="${L}" y="${H - 4}" font-size="9" fill="currentColor" opacity=".6">${ct(t0)} CT</text><text x="${W - R}" y="${H - 4}" font-size="9" fill="currentColor" opacity=".6" text-anchor="end">now</text></svg>`;
  }
  async function loadKraken() {
    if (busy || location.hash !== '#kraken' || document.hidden) return; busy = true;
    try {
      const r = await fetch(KR + '?t=' + Date.now(), {cache: 'no-store', signal: AbortSignal.timeout(70000)});
      const s = await r.json(), K = s.stocks || {}, F = K.fomo;
      if (!K.on || !F) { g('sfStatus').textContent = 'Stock bot is off (Alpaca keys missing in Render).'; busy = false; return; }
      const LV = K.live || {}, A = LV.account || {}, RO = LV.open || [], RC = LV.closed || [];
      const inOpen = RO.reduce((a, p) => a + p.usdIn + p.pnl, 0), todayPnl = (LV.today || 0) + RO.reduce((a, p) => a + p.pnl, 0);
      g('sfEq').textContent = A.equity != null ? usd(A.equity) : '–';
      const eq0 = A.equity != null ? A.equity - todayPnl : null;
      g('sfAll').innerHTML = `<span class="${cls(todayPnl)}">${sgn(todayPnl)} ${eq0 ? (todayPnl >= 0 ? '+' : '') + (todayPnl / eq0 * 100).toFixed(2) + '%' : ''}</span>`;
      { const oi = RO.reduce((a, p) => a + p.usdIn, 0), op = RO.reduce((a, p) => a + p.pnl, 0);
        g('sfOpenPnl').innerHTML = RO.length ? `<span class="${cls(op)}">${sgn(op)} ${(op >= 0 ? '+' : '') + (oi ? op / oi * 100 : 0).toFixed(2)}%</span>` : '0.00';
        g('sfCashB').textContent = A.cash != null ? usd(A.cash) : '–'; g('sfBP').textContent = A.buyingPower != null ? usd(A.buyingPower) : '–';
        g('sfNPos').textContent = String(RO.length);
        const lossToday = -(LV.today || 0), lim = LV.dailyLossUsd ?? 10;
        g('sfRiskLvl').innerHTML = LV.kill ? '<span class="dn">Buys off</span>' : lossToday >= lim ? '<span class="dn">Day stop hit</span>' : lossToday >= lim / 2 ? '<span style="color:#f6c343">Caution</span>' : '<span class="up">Safe</span>'; }
      const dayStart = (() => { const n = new Date(), c = new Date(n.toLocaleString('en-US', {timeZone: 'America/Chicago'})); return n.getTime() - (c.getHours() * 3600e3 + c.getMinutes() * 60e3 + c.getSeconds() * 1e3); })();
      const nToday = RO.filter(p => p.at >= dayStart).length + RC.filter(c => c.at >= dayStart).length;
      g('sfBuys').textContent = String(nToday);
      if (A.equity != null) { const all = A.equity - DEPOSIT; g('sfAllTime').innerHTML = `<span class="${cls(all)}">${sgn(all)} (${(all / DEPOSIT * 100).toFixed(1)}%)</span> <span class="lab" style="font-weight:400">since ${usd(DEPOSIT)} in</span>`; drawChart(A.equity, RC); }
      g('sfRisk').textContent = usd(inOpen);
      g('sfReal').innerHTML = `Real trading <b>${LV.on ? 'ON' : 'OFF'}</b>${LV.kill ? ' · <span class="dn">KILL SWITCH ON</span>' : ''}${LV.on && LV.whyNoBuy ? ' · not buying: ' + e(LV.whyNoBuy) : ''} · stops new buys after −$${LV.dailyLossUsd ?? 10} in a day · −${LV.hardStopPct ?? 25}% hard stop`;
      const age = K.lastPrices ? Math.round((Date.now() - K.lastPrices) / 1000) : null;
      lastOk = Date.now(); lastPx = K.lastPrices || null;
      g('sfStatus').innerHTML = `<b>Running.</b> <span id="sfAgo">Updated just now</span> · Session now: <b>${e(K.session)}</b> · prices ${/closed/i.test(K.session || '') ? 'paused: stock market closed (opens Sunday 7 PM CT)' : age == null ? '–' : age < 180 ? 'live' : '<span class="dn">STALE (' + Math.round(age / 60) + ' min)</span>'}${F.error ? ' · <span class="dn">' + e(F.error) + '</span>' : ''}`;
      const paperOf = b => F.open.find(p => p.base === b);
      const tIn = RO.reduce((a, p) => a + p.usdIn, 0), tPnl = RO.reduce((a, p) => a + p.pnl, 0);
      const totRow = RO.length ? `<div class="row"><div style="display:flex;justify-content:space-between;gap:8px;padding:10px 14px"><div class="l"><b>${RO.length > 1 ? 'All ' + RO.length + ' open trades' : '1 open trade'} (total)</b><span class="sub money">${usd(tIn)} in → worth ${usd(tIn + tPnl)} now</span></div><div class="r" style="text-align:right"><b class="${cls(tPnl)}">${sgn(tPnl)}</b>${pct(tIn ? tPnl / tIn * 100 : 0)}</div></div></div>` : '';
      const CARDS = K.cards || {};
      keepOpen('sfPos', RO.length ? RO.map(p => { const pp = paperOf(p.base); return stockCard(p, pp, CARDS[p.base] || {}, K.session,
        /* header built by stockCard */ `<b>${e(p.base)}</b><span class="sub money">${usd(p.usdIn)} in → worth ${usd(p.usdIn + p.pnl)} now</span><span class="sub">bought ${px(p.entry)} → now <b>${px(p.now)}</b>${p.src === "alpaca" ? " (real price from Alpaca)" : ""}${p.selling ? " · <span class=\"dn\">SELLING</span>" : ""}${pp ? ' · confidence ' + (pp.conf ?? '–') : ''}</span>`,
        `<b class="${cls(p.pnl)}">${sgn(p.pnl)}</b>${pct(p.pct)}`,
        `<div class="sub">${p.qty} shares · bought ${ct(p.at)} CT at ${px(p.entry)}${pp ? ' · stock was up ' + (+pp.dayGain).toFixed(1) + '% that day' + (pp.adds ? ' · ' + pp.adds + ' add' + (pp.adds > 1 ? 's' : '') : '') : ''}`
        + `<br><b>Stop:</b> ${pp ? '−' + pp.stopPct + '% (' + px(p.entry * (1 - pp.stopPct / 100)) + ')' : '–'} · hard stop −${LV.hardStopPct ?? 25}% (${px(p.entry * (1 - (LV.hardStopPct ?? 25) / 100))})`
        + `<br><b>If sold now:</b> about ${usd((p.usdIn + p.pnl) * 0.995)} back (${sgn((p.usdIn + p.pnl) * 0.995 - p.usdIn)}), using the bot's sell limit 0.5% under the bid`
        + `<br><b>Costs:</b> Alpaca charges no commission; the only cost is the gap between buy and sell prices (the spread), already in the numbers above.<br>Sells on: stop, or after +4% it falls back to +3% / its trail, or keeps half of a +10% gain, or confidence stays under 60 (bought at 70–79) / 70 (bought at 80+).${pp && pp.wait ? '<br><b>Now:</b> ' + e(pp.wait) : ''}</div>`); }).join('') : '<div class="empty">No open trades right now.</div>');
      const plans = (F.plans || []).map(P => row('p' + P.base, `<b>${e(P.base)}</b><span class="sub">limit buy waiting at ${px(P.limit)} (signal ${px(P.signal)})</span>`, `<span class="sub">${P.min} of 60 min</span>`, `<div class="sub">Buys if the price dips to ${px(P.limit)} within 60 min (confidence must still be 70+ then); after that it buys at the market only if the price is above ${px(P.signal)}, otherwise skips. A buy here is copied with real money.</div>`));
      const w = (F.watching || []).filter(x => !(F.plans || []).some(P => P.base === x.base)).sort((a, b) => (b.conf ?? -1) - (a.conf ?? -1)).slice(0, 8);
      keepOpen('sfBuy', plans.join('') + w.map(x => row('w' + x.base, `<b>${e(x.base)}</b><span class="sub">up ${(+x.ch).toFixed(1)}% today</span>`, `<b>${x.conf ?? '–'}</b><span class="sub">confidence</span>`, `<div class="sub">${e(x.why)}</div>`)).join('') || '<div class="hrow empty" style="padding:12px 14px">Nothing close right now.</div>');
      g('sfBuyNote').textContent = '(needs confidence 70+)';
      const rw = RC.filter(c => c.pnl > 0).length, rt = RC.reduce((a, c) => a + c.pnl, 0);
      const st = RC.filter(c => c.at >= dayStart), sl = st.filter(c => !(c.pnl > 0)).length, sp = st.reduce((a, c) => a + c.pnl, 0);
      g('sfSalesNote').innerHTML = (RC.length ? `Today: ${st.length} sold, <span class="${sl ? 'dn' : 'up'}">${sl} loss${sl === 1 ? '' : 'es'}</span> · all time ${RC.length} sales, ${rw} wins, ${sgn(rt)}` : 'No real sales yet') + `<br>Today's total ${sgn(todayPnl)} = sales ${sgn(sp)} + open trades ${sgn(tPnl)}`;
      keepOpen('sfSales', RC.slice(0, 30).map((c, i) => row('c' + i + c.at, `<b>${e(c.base)}</b><span class="sub">${ct(c.at)} CT</span>`, `<b class="${cls(c.pnl)}">${sgn(c.pnl)}</b>${pct(c.pct)}`, `<div class="sub">${usd(c.usdIn)} in · bought ${px(c.entry)} → sold ${px(c.exit)}<br>Why: ${e(c.why)}</div>`)).join(''));
      const pa = F.equity - F.startUsd;
      if (g('sfPaperFold')) g('sfPaperFold').hidden = !!K.realOnly || !F.open;
      g('sfPaperNote').textContent = `Paper value ${usd(F.equity)} (${sgn(pa)} since ${usd(F.startUsd)}) · ${F.trades} sales, ${F.wins} wins · ${F.open.length} open`;
      g('sfPaper').innerHTML = (F.open.length ? F.open.map(p => `<div class="hrow"><b>${e(p.base)}</b> in ${usd(p.usdIn)} · <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b> <span class="sub">· confidence ${p.conf ?? '–'} · stop −${p.stopPct}% · bought ${ct(p.at)} CT${p.wait ? ' · ' + e(p.wait) : ''}</span></div>`).join('') : '<div class="empty">No paper trades open.</div>')
        + (F.closed.length ? '<div class="sub" style="margin-top:6px">Paper sales: ' + F.closed.slice(0, 10).map(c => `${e(c.base)} <span class="${cls(c.pnl)}">${sgn(c.pnl)}</span> (${e(c.why)}, ${ct(c.at)})`).join(' · ') + '</div>' : '');
      g('sfRules').textContent = RULES;
      g('sfLog').textContent = (s.log || []).filter(l => /STOCK|FOMO|Alpaca|stocks|LIVE/i.test(l)).slice(0, 60).join('\n');
    } catch (err) { g('sfStatus').textContent = 'Could not reach the stock bot yet (it may be waking up). Retrying…'; }
    busy = false;
  }
  addEventListener('hashchange', loadKraken); addEventListener('visibilitychange', loadKraken); loadKraken(); setInterval(loadKraken, 20e3);   // owner Dec 11: 20 s (was 60 s), paused while the page is hidden

  // Main-view "FOMO stocks" fold (owner Dec 8 7:42 AM CT): the stock FOMO paper bot's buys and sells of running stocks.
  // Display only. Reads the same separate Kraken/stock server; refreshes every minute while the page is visible.
  async function loadStockFomo() {
    const box = g('fomoBox'); if (!box || document.hidden) return;
    try {
      const r = await fetch(KR + '?t=' + Date.now(), {cache: 'no-store', signal: AbortSignal.timeout(70000)});
      const K = (await r.json()).stocks || {};
      if (!K.on) { g('fomoNote').textContent = 'Stock bot is off.'; return; }
      const sum = F => { const all = F.equity - F.startUsd; return `${usd(F.equity)} (${sgn(all)}), ${F.trades} sales, ${F.wins} wins`; };
      const allOff = !K.fomoAll || K.fomoAll.rules === 'OFF';
      g('fomoNote').textContent = `${sum(K.fomo)}${allOff ? '' : ' · All-in: ' + sum(K.fomoAll)} · ${K.session}.${K.realOnly ? ' REAL Alpaca account (see the Alpaca tab).' : ' No real money.'}`;
      const book = (title, F) => `<h3 class="hs">${title}</h3>`
        + (F.open.length ? F.open.map(p => `<div class="hrow"><b>${e(p.base)}</b> in ${usd(p.usdIn)} · <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b><div class="sub">Confidence ${p.conf ?? '–'} (sells under 40) · stop -${p.stopPct}% · stock up ${(+p.dayGain).toFixed(1)}% today${p.adds ? ' · ' + p.adds + ' step-add' + (p.adds > 1 ? 's' : '') : ''} · bought ${ct(p.at)} CT${p.wait ? '<br>' + e(p.wait) : ''}</div></div>`).join('') : '<div class="empty">No open trade.</div>')
        + (F.closed.length ? '<div class="sub" style="margin:4px 0 8px">Recent sales: ' + F.closed.slice(0, 8).map(c => `${e(c.base)} <span class="${cls(c.pnl)}">${sgn(c.pnl)} (${c.pct.toFixed(1)}%)</span> ${e(c.why)}, ${ct(c.at)}`).join(' · ') + '</div>' : '');
      const w = (K.fomo.watching || []).slice(0, 10);
      box.innerHTML = '<p class="note" style="margin:0 0 6px">Stock bot (the real Alpaca account copies it): buys running stocks at confidence 70+, size 10% at 70 up to everything at 100, stop −25%. Full rules and the real account are on the Alpaca tab.</p>'
        + book('STOCK FOMO BOT', K.fomo) + (allOff ? '' : book('ALL-IN TEST: whole balance, one trade at a time', K.fomoAll))
        + '<h3 class="hs">RUNNING STOCKS NOW</h3>' + (w.length ? w.map(x => `<div class="hrow"><b>${e(x.base)}</b> <span class="sub">+${(+x.ch).toFixed(1)}% today${x.conf != null ? ' · confidence ' + x.conf : ''} · ${e(x.why)}</span></div>`).join('') : '<div class="empty">None right now (the list fills after the 8:30 AM CT open).</div>');
    } catch (err) { if (g('fomoNote')) g('fomoNote').textContent = 'Could not reach the stock bot yet (it may be waking up).'; }
  }
  loadStockFomo(); setInterval(loadStockFomo, 60e3);
})();
