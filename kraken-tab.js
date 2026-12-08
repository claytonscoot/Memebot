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
  let busy = false;
  async function loadKraken() {
    if (busy || location.hash !== '#kraken') return; busy = true;
    try {
      const r = await fetch(KR + '?t=' + Date.now(), {cache: 'no-store', signal: AbortSignal.timeout(70000)});
      const s = await r.json();
      for (const id of ['kEq', 'kReal', 'kOpen', 'kClosed', 'kWatch']) { const sec = g(id).closest && g(id).closest('section'); if (sec) sec.hidden = s.cryptoOn === false; }   // owner Dec 8: stocks only
      const all = s.equity - s.startUsd;
      g('kEq').textContent = usd(s.equity);
      g('kAll').innerHTML = `<span class="${cls(all)}">${sgn(all)}</span>`;
      g('kCash').textContent = usd(s.cash);
      g('kTr').textContent = `${s.trades} (${s.wins})`;
      const age = Math.round((Date.now() - s.load.lastPrices) / 1000);
      g('kStatus').textContent = `Started with ${usd(s.startUsd)} on ${ct(s.startedAt)} CT · prices ${age < 180 ? 'live (' + age + 's ago)' : 'STALE (' + Math.round(age / 60) + ' min ago)'} · strategy ${s.strat}`;
      if (!s.keySet) g('kReal').textContent = 'Not connected yet. Add KRAKEN_API_KEY and KRAKEN_API_SECRET in Render (service kraken-paper-bot). The key is only used to read your balance.';
      else if (!s.real) g('kReal').textContent = 'Key added. Reading your balance…';
      else if (!s.real.ok) g('kReal').innerHTML = `<span class="dn">Key problem: ${e(s.real.error)}</span>`;
      else g('kReal').innerHTML = `Connected (read only). ${s.real.totalUsd != null ? 'Total about <b>' + usd(s.real.totalUsd) + '</b>. ' : ''}` + Object.entries(s.real.balances).map(([k, v]) => `${e(k)} ${v}`).join(' · ') + ` <span class="sub">(checked ${ct(s.real.at)} CT)</span>`;
      g('kOpen').innerHTML = s.open.length ? s.open.map(p => `<div style="padding:8px 0;border-bottom:1px solid var(--rule)"><b>${e(p.base)}</b> · in ${usd(p.usdIn)} · now <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b><div class="sub" style="font-size:13px">Bought ${px(p.entry)} at ${ct(p.at)} CT · now ${px(p.now)} · stop ${px(p.stop)} (${p.stopPct.toFixed(1)}%)${p.tp1 ? ' · first target ' + px(p.tp1) : ' · first third sold, rest trailing'}</div></div>`).join('') : '<div class="note" style="margin:0">No open paper trades.</div>';
      g('kClosed').innerHTML = s.closed.length ? s.closed.slice(0, 25).map(c => `<tr><td>${e(c.base)}</td><td>${ct(c.at)}</td><td class="${cls(c.pnl)}">${sgn(c.pnl)} (${c.pct.toFixed(1)}%)</td><td>${e(c.why)}</td></tr>`).join('') : '<tr><td colspan="4">No paper sales yet.</td></tr>';
      g('kWatch').innerHTML = s.watching.map(w => `<b>${e(w.base)}</b>: ${e(w.why)}`).join(' · ') || 'Starting…';
      const K = s.stocks || {on: false};
      if (!K.on) { g('sStatus').textContent = 'Off until ALPACA_KEY and ALPACA_SECRET are added in Render (service kraken-paper-bot).'; }
      else {
        const sa = K.equity - K.startUsd;
        g('sEq').textContent = usd(K.equity); g('sAll').innerHTML = `<span class="${cls(sa)}">${sgn(sa)}</span>`; g('sCash').textContent = usd(K.cash); g('sTr').textContent = `${K.trades} (${K.wins})`;
        g('sStatus').innerHTML = `Session now: <b>${e(K.session)}</b>${K.error ? ' · <span class="dn">' + e(K.error) + '</span>' : ''}`;
        g('sOpen').innerHTML = K.open.length ? K.open.map(p => `<div style="padding:8px 0;border-bottom:1px solid var(--rule)"><b>${e(p.base)}</b> · in ${usd(p.usdIn)} · now <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b><div class="sub" style="font-size:13px">Bought ${px(p.entry)} at ${ct(p.at)} CT · now ${px(p.now)} · stop ${px(p.stop)} (${p.stopPct.toFixed(1)}%)${p.tp1 ? ' · first target ' + px(p.tp1) : ' · first third sold, rest trailing'}</div></div>`).join('') : '<div class="note" style="margin:0">No open stock trades.</div>';
        g('sClosed').innerHTML = K.closed.length ? K.closed.slice(0, 25).map(c => `<tr><td>${e(c.base)}</td><td>${ct(c.at)}</td><td class="${cls(c.pnl)}">${sgn(c.pnl)} (${c.pct.toFixed(1)}%)</td><td>${e(c.why)}</td></tr>`).join('') : '<tr><td colspan="4">No stock sales yet.</td></tr>';
        g('sWatch').innerHTML = K.watching.map(w => `<b>${e(w.base)}</b>: ${e(w.why)}`).join(' · ') || 'Starting…';
      }
      const fomoBox = (id, F) => {
        if (!K.on || !F) { g(id).textContent = 'Starts once stocks are on.'; return; }
        const all = F.equity - F.startUsd;
        g(id).innerHTML = `Value <b>${usd(F.equity)}</b> (<span class="${cls(all)}">${sgn(all)}</span> since start) · cash ${usd(F.cash)} · ${F.trades} sales, ${F.wins} wins${F.error ? ' · <span class="dn">' + e(F.error) + '</span>' : ''}`
          + (F.open.length ? '<div style="margin-top:6px">' + F.open.map(p => `<div><b>${e(p.base)}</b> in ${usd(p.usdIn)} · <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b> · confidence ${p.conf ?? '–'} · stop -${p.stopPct}% · up ${(+p.dayGain).toFixed(1)}% today${p.added ? ' · added $7' : ''}</div>`).join('') + '</div>' : '<div>No open trades.</div>')
          + (F.closed.length ? '<div style="margin-top:6px">' + F.closed.slice(0, 10).map(c => `<div>${e(c.base)} ${ct(c.at)}: <span class="${cls(c.pnl)}">${sgn(c.pnl)} (${c.pct.toFixed(1)}%)</span> · ${e(c.why)} · held ${c.heldMin} min${c.shadow10 != null && c.shadow10 !== 'same as real' ? ' · 10-min rule would have made ' + sgn(c.shadow10) : ''}</div>`).join('') + '</div>' : '')
          + (F.watching && F.watching.length ? '<div class="sub" style="margin-top:6px">Running stocks: ' + F.watching.slice(0, 12).map(w => `${e(w.base)} +${(+w.ch).toFixed(0)}%${w.conf != null ? ' (conf ' + w.conf + ')' : ''}: ${e(w.why)}`).join(' · ') + '</div>' : '');
      };
      fomoBox('fNorm', K.fomo); fomoBox('fAll', K.fomoAll);
      const LV = K.live;
      g('sLive').innerHTML = !LV ? 'Not checked yet.' : `${LV.keyLive ? 'Key works' : 'Key not working'}${LV.account ? ` · account ${e(LV.account.status)} · cash <b>${usd(LV.account.cash)}</b>` : ''} · real trading <b>${LV.on ? 'ON' : 'OFF'}</b>${LV.kill ? ' · KILL SWITCH ON' : ''} · ${LV.tradePct}% per trade · stops new buys after −$${LV.dailyLossUsd} in a day${LV.whyNoBuy ? ' · not buying: ' + e(LV.whyNoBuy) : ''}`
        + (LV.open.length ? '<div>' + LV.open.map(p => `<div><b>${e(p.base)}</b> in ${usd(p.usdIn)} · <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b> · stop ${p.stopPct.toFixed(1)}%</div>`).join('') + '</div>' : '');
      const L = s.load;
      g('kLoad').innerHTML = `Kraken bot (its own free server): <b>${L.memoryMB} MB</b> memory, <b>${L.cpuPct}%</b> CPU, <b>${L.krakenReqLastHour}</b> Kraken requests this hour (${L.krakenErrLastHour} errors)${K.on ? `, <b>${K.reqLastHour}</b> Alpaca requests (${K.errLastHour} errors)` : ''}.<br>Live Solana bots: 0 MB, 0% CPU, 0 requests used by this bot. It never calls Jupiter or Solana.<br>Saved data: ${e(L.kv || 'not saved yet')}`;
      g('kLog').textContent = s.log.join('\n');
    } catch (err) { g('kStatus').textContent = 'Could not reach the Kraken bot yet (it may be waking up). Retrying…'; }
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
      g('fomoNote').textContent = `Normal: ${sum(K.fomo)} · All-in: ${sum(K.fomoAll)} · ${K.session}. No real money.`;
      const book = (title, F) => `<h3 class="hs">${title}</h3>`
        + (F.open.length ? F.open.map(p => `<div class="hrow"><b>${e(p.base)}</b> in ${usd(p.usdIn)} · <b class="${cls(p.pnl)}">${sgn(p.pnl)} (${p.pct.toFixed(1)}%)</b><div class="sub">Confidence ${p.conf ?? '–'} (sells under 40) · stop -${p.stopPct}% · stock up ${(+p.dayGain).toFixed(1)}% today${p.adds ? ' · ' + p.adds + ' step-add' + (p.adds > 1 ? 's' : '') : ''} · bought ${ct(p.at)} CT${p.wait ? '<br>' + e(p.wait) : ''}</div></div>`).join('') : '<div class="empty">No open trade.</div>')
        + (F.closed.length ? '<div class="sub" style="margin:4px 0 8px">Recent sales: ' + F.closed.slice(0, 8).map(c => `${e(c.base)} <span class="${cls(c.pnl)}">${sgn(c.pnl)} (${c.pct.toFixed(1)}%)</span> ${e(c.why)}, ${ct(c.at)}`).join(' · ') + '</div>' : '');
      const w = (K.fomo.watching || []).slice(0, 10);
      box.innerHTML = '<p class="note" style="margin:0 0 6px">Paper only. Same rules as the main bot (since Dec 8 8:30 AM CT): finds stocks up 5%+ today (Alpaca top gainers, $2+) still rising on volume; buys at confidence 70+ (stock 80% + market 20%) with 35% / 20% / 10% of the book; stop = hourly swing + 3 (max −18%), break-even +1.5% after +10%, keeps half the best gain after +10%, adds $10 at every +15% (own 20% trail); a losing sale needs the trade 15+ min old (no minimum loss for stocks); a winning sale waits until it has been up $1; after a loss, 4 h pause on that stock. All-in test: whole balance, one trade at a time, no adds. Runs 8:30 AM – 7 PM CT.</p>'
        + book('NORMAL: main-bot sizing 35/20/10%', K.fomo) + book('ALL-IN TEST: whole balance, one trade at a time', K.fomoAll)
        + '<h3 class="hs">RUNNING STOCKS NOW</h3>' + (w.length ? w.map(x => `<div class="hrow"><b>${e(x.base)}</b> <span class="sub">+${(+x.ch).toFixed(1)}% today${x.conf != null ? ' · confidence ' + x.conf : ''} · ${e(x.why)}</span></div>`).join('') : '<div class="empty">None right now (the list fills after the 8:30 AM CT open).</div>');
    } catch (err) { if (g('fomoNote')) g('fomoNote').textContent = 'Could not reach the stock bot yet (it may be waking up).'; }
  }
  loadStockFomo(); setInterval(loadStockFomo, 60e3);
})();
