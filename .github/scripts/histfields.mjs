const H = await (await fetch('https://memebot-live-bots.onrender.com/state/audit-data/history.json')).json();
console.log(Object.keys(H)); const L = H.trades.filter(t => t.pnl < 0); console.log('trades', H.trades.length, 'losers', L.length);
console.log(JSON.stringify(L.slice(-3))); console.log(JSON.stringify((H.positions || []).slice(0, 2)).slice(0, 3000));
const M = await (await fetch('https://memebot-live-bots.onrender.com/state/audit-data/market-history.json')).json(); console.log('mh', M.length, JSON.stringify(M[0]), JSON.stringify(M[M.length - 1]));
