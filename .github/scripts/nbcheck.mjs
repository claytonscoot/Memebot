const S = 'https://memebot-live-bots.onrender.com/state/';
const j = async u => { const r = await fetch(u); return r.ok ? r.json() : null; };
const H = await j(S + 'audit-data/history.json'), FL = await j(S + 'bounce-data/funnel-flush.json'), W = await j(S + 'audit-data/wallet.json');
const all = [...(H.trades || []), ...(H.positions || [])];
for (const c of FL.in || []) {
  const hits = all.filter(t => t.coin === c.coin || String(t.file || '').includes(c.mint.slice(0, 8)));
  console.log('NB', c.coin, c.mint, 'past trades/positions in history:', hits.length);
}
console.log('WALLET', JSON.stringify({at: new Date(W.at).toISOString(), sol: W.sol, solPrice: W.solPrice, solUsd: W.solUsd, coinsUsd: W.coinsUsd, total: W.total, coins: W.coins.map(c => c.name + ' $' + c.usd.toFixed(2) + (c.managed ? '' : ' (unmanaged)'))}));
