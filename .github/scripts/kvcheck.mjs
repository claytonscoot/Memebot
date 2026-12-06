const S='https://memebot-live-bots.onrender.com/state/';
const m=await (await fetch(S+'audit-data/memory.json')).json(); console.log(JSON.stringify(m.kvStore||m).slice(0,4000));
