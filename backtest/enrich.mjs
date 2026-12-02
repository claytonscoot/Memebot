// Add main pool and top-10 holder share for a list of coins. Read-only.
import fs from 'node:fs';
const JUP = 'https://lite-api.jup.ag', GT = 'https://api.geckoterminal.com/api/v2';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function j(u) { for (let i = 0; i < 5; i++) { try { const r = await fetch(u); if (r.status === 429) { await sleep(8000); continue; } if (!r.ok) throw new Error(r.status); return await r.json(); } catch (e) { if (i === 4) throw e; await sleep(2000); } } }
const list = JSON.parse(fs.readFileSync('backtest/cand_base.json', 'utf8')), out = [];
for (const c of list) {
  const row = {...c, pool: null, top10Pct: null};
  try { const t = (await j(`${JUP}/tokens/v2/search?query=${c.mint}`)).find(x => x.id === c.mint); if (t) { row.top10Pct = t.audit?.topHoldersPercentage != null ? +t.audit.topHoldersPercentage.toFixed(1) : null; row.holders = t.holderCount ?? row.holders; row.liqUsd = Math.round(t.liquidity ?? row.liqUsd); row.mcapUsd = Math.round(t.mcap ?? row.mcapUsd); row.mintOff = !!t.audit?.mintAuthorityDisabled; row.freezeOff = !!t.audit?.freezeAuthorityDisabled; } } catch (e) {}
  try { const p = await j(`${GT}/networks/solana/tokens/${c.mint}/pools?page=1`); row.pool = p.data?.[0]?.attributes?.address || null; } catch (e) {}
  await sleep(2200); out.push(row); console.log(row.symbol, row.pool, row.top10Pct);
}
fs.writeFileSync(process.argv[2] || 'job.json', JSON.stringify(out, null, 1));
