const r = await fetch('https://memebot-live-bots.onrender.com/state/auto-data/CM65K38b.json'); const s = await r.json();
const sup = s.info?.supply || s.info?.circSupply; console.log('updated', new Date(s.updated).toISOString(), 'price', s.price, 'mcap', s.info?.mcap, 'mc from price', sup ? s.price * sup : null, 'ch24h', s.info?.ch24h, 'conf', s.confidence, 'waiting', s.waiting);
