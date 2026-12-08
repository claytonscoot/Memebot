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
      const L = s.load;
      g('kLoad').innerHTML = `Kraken bot (its own free server): <b>${L.memoryMB} MB</b> memory, <b>${L.cpuPct}%</b> CPU, <b>${L.krakenReqLastHour}</b> Kraken requests this hour (${L.krakenErrLastHour} errors)${K.on ? `, <b>${K.reqLastHour}</b> Alpaca requests (${K.errLastHour} errors)` : ''}.<br>Live Solana bots: 0 MB, 0% CPU, 0 requests used by this bot. It never calls Jupiter or Solana.<br>Saved data: ${e(L.kv || 'not saved yet')}`;
      g('kLog').textContent = s.log.join('\n');
    } catch (err) { g('kStatus').textContent = 'Could not reach the Kraken bot yet (it may be waking up). Retrying…'; }
    busy = false;
  }
  addEventListener('hashchange', loadKraken); loadKraken(); setInterval(loadKraken, 60e3);
})();
