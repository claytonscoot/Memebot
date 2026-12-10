const B='https://memebot-live-bots.onrender.com/state/';
for (const f of ['stank-data_stank.json','bounce-data_J8PSdNP3.json','bounce-data_METvsvVR.json','auto-data_7SL2VnfY.json']) { try {
  const j = await (await fetch(B+'conf-data/'+f)).json(); const R = j.rows, l = R[R.length-1];
  const t = (await (await fetch('https://lite-api.jup.ag/tokens/v2/search?query=' + j.mint)).json())[0] || {};
  console.log('RED', JSON.stringify({coin: j.coin, conf: l[2], confs: R.slice(-30).map(r=>r[2]).join(','), why: j.why[l[8]], mc: Math.round(t.mcap), liq: Math.round(t.liquidity), ch1h: t.stats1h?.priceChange, ch24h: t.stats24h?.priceChange, ch6h: t.stats6h?.priceChange, b1h: Math.round(t.stats1h?.buyVolume||0), s1h: Math.round(t.stats1h?.sellVolume||0), mkt: l[7]}));
  await new Promise(r=>setTimeout(r,500)); } catch (e) { console.log('ERR', f, e.message); } }
