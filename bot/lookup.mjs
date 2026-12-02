// Look up coins by name/ticker on Jupiter and save the safety facts (read-only, no trading).
import fs from 'fs';
const q = process.env.QUERY || '';
const r = await (await fetch('https://lite-api.jup.ag/tokens/v2/search?query=' + encodeURIComponent(q))).json();
const out = (Array.isArray(r) ? r : []).map(t => ({mint: t.id, symbol: t.symbol, name: t.name, created: t.firstPool?.createdAt || t.createdAt, mcap: t.mcap, liq: t.liquidity, holders: t.holderCount,
  top10: t.audit?.topHoldersPercentage, devPct: t.audit?.devBalancePercentage, mintOff: t.audit?.mintAuthorityDisabled, freezeOff: t.audit?.freezeAuthorityDisabled, sus: t.audit?.isSus,
  verified: t.isVerified, organic: t.organicScoreLabel, launchpad: t.launchpad, graduated: t.graduatedAt, s5m: t.stats5m, s1h: t.stats1h, s24h: t.stats24h, price: t.usdPrice}));
fs.mkdirSync('out', {recursive: true});
fs.writeFileSync('out/lookup.json', JSON.stringify({query: q, at: Date.now(), results: out}, null, 1));
console.log(out.length + ' results');
