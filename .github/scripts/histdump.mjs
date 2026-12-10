const H = await (await fetch('https://memebot-live-bots.onrender.com/state/audit-data/history.json')).json();
console.log('H ' + JSON.stringify(H));
