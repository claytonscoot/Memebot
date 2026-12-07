const S='https://memebot-live-bots.onrender.com/state/';
const s=await (await fetch(S+'auto-data/CM65K38b.json')).json();
const sup=s.info?.supply||(s.info?.mcap&&s.price?s.info.mcap/s.price:null), mc=x=>x&&sup?'$'+(x*sup/1e6).toFixed(2)+'M':x;
const c=(s.closed||[]).slice(-3).map(t=>({at:new Date(t.at-6*3.6e6).toISOString().slice(5,16),price:mc(t.price||t.exit||t.px),out:t.out,why:(t.why||'').slice(0,60)}));
const P=(s.positions||[])[0]; console.log(JSON.stringify({nowMC:mc(s.price), lastPos:P?{entry:mc(P.entry),high:mc(P.high),low:mc(P.low),pnl:P.pnl,why:P.why}:null, closed:c, waiting:s.waiting, conf:s.confidence, log:(s.log||[]).slice(-8).map(x=>[new Date(x[0]-6*3.6e6).toISOString().slice(11,16),String(x[1]).slice(0,140)])}));
