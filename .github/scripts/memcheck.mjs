const S='https://memebot-live-bots.onrender.com/state/audit-data/';
const j=await (await fetch(S+'memory.json')).json(); delete j.providerFields; console.log(JSON.stringify(j).slice(0,6000));
