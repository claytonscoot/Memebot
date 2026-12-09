// Read-only: CLAUDIA's recent losses and what its loss reviews changed (owner Dec 9).
const S = 'https://memebot-live-bots.onrender.com/state/';
const get = async u => { try { const r = await fetch(S + u); return r.ok ? await r.json() : null; } catch (e) { return null; } };
const ct = t => t ? new Date(t - 6 * 3.6e6).toISOString().slice(5, 16).replace('T', ' ') : '-';
const H = await get('audit-data/history.json');
const P = (H?.positions || []).filter(p => /CLAUDIA/i.test(p.coin)).sort((a, b) => a.openedAt - b.openedAt);
for (const p of P) console.log('POS', p.coin, 'open', ct(p.openedAt), 'close', ct(p.closedAt), 'pnl', p.pnl?.toFixed(2), 'in', p.capIn?.toFixed(2), 'entry', p.entry, 'mfe', p.mfePct?.toFixed(1), 'mae', p.maePct?.toFixed(1), '|', (p.why || '').slice(0, 160), '| ctx', JSON.stringify(p.ctx || {}).slice(0, 300), '| thesis', JSON.stringify(p.thesis || {}).slice(0, 250));
const T = (H?.trades || []).filter(t => /CLAUDIA/i.test(t.coin)); const files = [...new Set(T.map(t => t.file).filter(Boolean))]; console.log('files', files);
for (const t of T.slice(-12)) console.log('TR', ct(t.at), t.side || '', t.pnl?.toFixed?.(2), (t.why || '').slice(0, 140), 'conf', t.conf ?? t.ctx?.conf);
for (const f of files) { const s = await get(f); if (!s) { console.log('no state', f); continue; }
  console.log('STATE', f, 'conf', s.confidence, 'waiting', (s.waiting || '').slice(0, 120));
  console.log('lossLock', JSON.stringify(s.lossLock)); console.log('tune', JSON.stringify(s.tune)); console.log('tuneLog', JSON.stringify((s.tuneLog || []).slice(-10)));
  console.log('needRecover', JSON.stringify(s.needRecover), 'lastStopPrice', s.lastStopPrice);
  for (const r of (s.reviews || []).slice(-4)) console.log('REVIEW', JSON.stringify(r).slice(0, 700));
  for (const c of (s.closed || []).slice(0, 6)) console.log('CLOSED', ct(c.at), c.pnl?.toFixed?.(2), (c.why || '').slice(0, 150), (c.review || '').slice(0, 300));
}
