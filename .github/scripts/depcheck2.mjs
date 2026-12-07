const S='https://memebot-live-bots.onrender.com/state/';
const w=await (await fetch(S+'audit-data/wallet.json')).json(); console.log(JSON.stringify({total:w.totalUsd,sol:w.solUsd,coins:w.coinsUsd,solPrice:w.solPrice,keys:Object.keys(w)}).slice(0,600));
