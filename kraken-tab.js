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
  const RULES = 'Paper only (fake money on real stock prices). Same rules as the memecoin bot (since Dec 9): finds stocks up 5%+ today ($2+) that are still rising; buys at confidence 70+ (stock 80% + market 20%; the market is skipped when the stock is up 1%+ on the hour and the day); size 35% / 20% / 10% of the account; the buy waits halfway down to the 1-hour low for up to 60 min, then buys at the market only if the price is still above the signal; stop −18%; once up +4% it never sells under +3% and trails under the best price; keeps half the best gain after +10%; adds $10 at every +15%; a winning sale needs $1+; after a loss, 6 h pause on that stock and the next buy needs higher confidence. Trades 24/5 (Sun 7 PM – Fri 7 PM CT); overnight it uses live overnight quotes and needs a spread under 1%.';
  let busy = false;
  async function loadKraken() {
    if (busy || location.hash !== '#kraken') return; busy = true;
    try {
      const r = await fetch(KR + '?t=' + Date.now(), {cache: 'no-store', signal: AbortSignal.timeout(70000)});
      const s = await r.json(), K = s.stocks || {}, F = K.fomo;
      if (!K.on || !F) { g('sfStatus').textContent = 'Stock bot is off (Alpaca keys missing in Render).'; busy = false; return; }
      const all = F.equity - F.startUsd, inOpen = F.open.reduce((a, p) => a + p.usdIn, 0);
      g('sfEq').textContent = usd(F.equity);
      g('sfAll').innerHTML = `<span class="${cls(all)}">${sgn(all)}</span>`;
      g('sfRisk').textContent = usd(inOpen);
      g('sfTr').textContent = `${F.trades} (${F.wins})`;
      const age = K.lastPrices ? Math.round((Date.now() - K.lastPrices) / 1000) : null;
      g('sfStatus').innerHTML = `Session now: <b>${e(K.session)}</b> · market ${F.market}/100 · prices ${age == null ? '–' : age < 180 ? 'live' : '<span class="dn">STALE (' + Math.round(age / 60) + ' min)</span>'} · started with ${usd(F.startUsd)}${F.error ? ' · <span class="dn">' + e(F.error) + '</span>' : ''}`;
      keepOpen('sfPos', F.open.length ? F.open.map(p => row('o' + p.base,
        `<b>${e(p.base)}</b><span class="sub money">${usd(p.usdIn)} in → worth ${usd(p.usdIn + p.pnl)} now</span><span class="sub">bought ${px(p.entry)} → now ${px(p.now)} · confidence ${p.conf ?? '–'}</span>`,
        `<b class="${cls(p.pnl)}">${sgn(p.pnl)}</b>${pct(p.pct)}`,
        `<div class="sub">Bought ${ct(p.at)} CT · stock was up ${(+p.dayGain).toFixed(1)}% that day · stop −${p.stopPct}% (${px(p.entry * (1 - p.stopPct / 100))})${p.adds ? ' · ' + p.adds + ' step-add' + (p.adds > 1 ? 's' : '') : ''}<br>Sells when: stop, or after +4% it falls back to +3% / its trail, or keeps half of a +10% gain, or confidence stays under 40.${p.wait ? '<br><b>Now:</b> ' + e(p.wait) : ''}</div>`)).join('') : '<div class="hrow empty" style="padding:12px 14px">No open trades.</div>');
      const plans = (F.plans || []).map(P => row('p' + P.base, `<b>${e(P.base)}</b><span class="sub">limit buy waiting at ${px(P.limit)} (signal ${px(P.signal)})</span>`, `<span class="sub">${P.min} of 60 min</span>`, `<div class="sub">Buys if the price dips to ${px(P.limit)} within 60 min; after that it buys at the market only if the price is above ${px(P.signal)}, otherwise skips.</div>`));
      const w = (F.watching || []).filter(x => !(F.plans || []).some(P => P.base === x.base)).sort((a, b) => (b.conf ?? -1) - (a.conf ?? -1)).slice(0, 8);
      keepOpen('sfBuy', plans.join('') + w.map(x => row('w' + x.base, `<b>${e(x.base)}</b><span class="sub">up ${(+x.ch).toFixed(1)}% today</span>`, `<b>${x.conf ?? '–'}</b><span class="sub">confidence</span>`, `<div class="sub">${e(x.why)}</div>`)).join('') || '<div class="hrow empty" style="padding:12px 14px">Nothing close right now.</div>');
      g('sfBuyNote').textContent = '(needs confidence 70+)';
      g('sfSalesNote').textContent = F.closed.length ? `${F.trades} sales, ${F.wins} wins, ${sgn(F.realized)} total` : 'No sales yet';
      keepOpen('sfSales', F.closed.slice(0, 30).map((c, i) => row('c' + i + c.at, `<b>${e(c.base)}</b><span class="sub">${ct(c.at)} CT · held ${c.heldMin} min</span>`, `<b class="${cls(c.pnl)}">${sgn(c.pnl)}</b>${pct(c.pct)}`, `<div class="sub">${usd(c.usdIn)} in · bought ${px(c.entry)} → sold ${px(c.exit)}<br>Why: ${e(c.why)}</div>`)).join(''));
      g('sfRules').textContent = RULES;
      const LV = K.live;
      g('sfReal').innerHTML = !LV ? '' : `Real money: <b>${LV.on ? 'ON' : 'OFF'}</b>${LV.account ? ' · Alpaca cash ' + usd(LV.account.cash) : ''}${LV.on && LV.whyNoBuy ? ' · not buying: ' + e(LV.whyNoBuy) : ''}${LV.copiesPaper ? ' · copies this paper bot' : ''}${(LV.open || []).length ? ' · ' + LV.open.map(p => `${e(p.base)} <span class="${cls(p.pnl)}">${sgn(p.pnl)}</span>`).join(', ') : ''}`;
      g('sfLive').innerHTML = '<b>Real stock account (Alpaca):</b> ' + (!LV ? 'not checked yet.' : `${LV.keyLive ? 'key works' : 'key not working'}${LV.account ? ` · account ${e(LV.account.status)} · cash ${usd(LV.account.cash)}` : ''} · real trading <b>${LV.on ? 'ON' : 'OFF'}</b>`);
      g('sfLog').textContent = (s.log || []).filter(l => /STOCK|FOMO|Alpaca|stocks/i.test(l)).slice(0, 60).join('\n');
    } catch (err) { g('sfStatus').textContent = 'Could not reach the stock bot yet (it may be waking up). Retrying…'; }
    busy = false;
  }
  addEventListener('hashchange', loadKraken); loadKraken(); setInterval(loadKraken, 60e3);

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
      g('fomoNote').textContent = `${sum(K.fomo)}${allOff ? '' : ' · All-in: ' + sum(K.fomoAll)} · ${K.session}. No real money.`;
      const book = (title, F) => `<h3 class="hs">${title}</h3>`
        + (F.open.length ? F.open.map(p => `<div class="hrow"><b>${e(p.base)}</b> in ${usd(p.usdIn)} · <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b><div class="sub">Confidence ${p.conf ?? '–'} (sells under 40) · stop -${p.stopPct}% · stock up ${(+p.dayGain).toFixed(1)}% today${p.adds ? ' · ' + p.adds + ' step-add' + (p.adds > 1 ? 's' : '') : ''} · bought ${ct(p.at)} CT${p.wait ? '<br>' + e(p.wait) : ''}</div></div>`).join('') : '<div class="empty">No open trade.</div>')
        + (F.closed.length ? '<div class="sub" style="margin:4px 0 8px">Recent sales: ' + F.closed.slice(0, 8).map(c => `${e(c.base)} <span class="${cls(c.pnl)}">${sgn(c.pnl)} (${c.pct.toFixed(1)}%)</span> ${e(c.why)}, ${ct(c.at)}`).join(' · ') + '</div>' : '');
      const w = (K.fomo.watching || []).slice(0, 10);
      box.innerHTML = '<p class="note" style="margin:0 0 6px">Paper only. Same rules as the memecoin bot (since Dec 9 8:28 PM CT): finds stocks up 5%+ today (Alpaca top gainers, $2+) still rising; buys at confidence 70+ (stock 80% + market 20%; market skipped if the stock is up 1%+ on the hour and the day) with 35% / 20% / 10% of the book; the buy rests halfway down to the 1-hour low for up to 60 min, then buys at the market only if still above the signal; stop −18%; once up +4% it never sells under +3% and trails 7–20% under the best; keeps half the best gain after +10%; adds $10 at every +15%; a winning sale needs $1+; after a loss, 6 h pause on that stock and the next buy needs higher confidence. Trades 24/5: overnight it uses live overnight quotes (spread under 1%).</p>'
        + book('STOCK FOMO BOT', K.fomo) + (allOff ? '' : book('ALL-IN TEST: whole balance, one trade at a time', K.fomoAll))
        + '<h3 class="hs">RUNNING STOCKS NOW</h3>' + (w.length ? w.map(x => `<div class="hrow"><b>${e(x.base)}</b> <span class="sub">+${(+x.ch).toFixed(1)}% today${x.conf != null ? ' · confidence ' + x.conf : ''} · ${e(x.why)}</span></div>`).join('') : '<div class="empty">None right now (the list fills after the 8:30 AM CT open).</div>');
    } catch (err) { if (g('fomoNote')) g('fomoNote').textContent = 'Could not reach the stock bot yet (it may be waking up).'; }
  }
  loadStockFomo(); setInterval(loadStockFomo, 60e3);
})();
