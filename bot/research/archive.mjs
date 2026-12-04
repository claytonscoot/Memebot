// Research archive (owner, Dec 4: "Do not delete historical research data"). Runs hourly in GitHub Actions, never on
// Render. Reads the public live results (/state-all) and appends every SETTLED research record to the research-archive
// branch, one file per collector per day, de-duplicated by key. The bot state files only keep recent records (and the
// free Key Value store is nearly full), so this branch is the permanent copy. Read-only toward the bots; no wallet data.
// node bot/research/archive.mjs <archiveDir> [stateUrl]
import fs from 'node:fs';
const DIR = process.argv[2] || 'archive', URL = process.argv[3] || 'https://memebot-live-bots.onrender.com/state-all';
const S = await (await fetch(URL, {signal: AbortSignal.timeout(60e3)})).json();
if (!S || typeof S !== 'object' || !Object.keys(S).length) { console.log('no state'); process.exit(0); }
const out = {cmp: [], v3: [], rejects: [], pp2: [], xs: [], trades: [], positions: [], wakes: [], probes: []};
const day = t => new Date(t).toISOString().slice(0, 10);
for (const [k, raw] of Object.entries(S)) {
  let v = raw; if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { continue; } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
  const coin = v.coin || null, mint = v.mint || null;
  for (const r of v.cmpLog || []) out.cmp.push({key: r.id, file: k, ...r});
  for (const r of v.v3Log || []) if (r.done) out.v3.push({key: k + ':' + r.at, file: k, coin, mint, ...r});
  for (const r of v.rejects || []) if (r.done) out.rejects.push({key: k + ':' + r.at, file: k, coin, mint, ...r});
  for (const r of v.pp2Log || []) if (r.done) out.pp2.push({key: k + ':' + r.at, file: k, coin, mint, ...r});
  for (const r of v.xsLog || []) out.xs.push({key: k + ':' + r.at, file: k, ...r});
  if (k === 'bounce-data/pool.json') { for (const r of v.cmpLog || []) out.cmp.push({key: r.id, file: k, ...r});
    for (const r of v.wakes || []) if (r.done) out.wakes.push({key: r.key + ':' + r.at, ...r}); for (const r of v.probes || []) if (r.done) out.probes.push({key: r.key + ':' + r.at, ...r}); }
  if (k === 'audit-data/history.json') { for (const r of v.trades || []) out.trades.push({key: (r.sig || '') + ':' + r.at, ...r}); for (const r of v.positions || []) out.positions.push({key: r.coin + ':' + r.openedAt, at: r.closedAt || r.openedAt, ...r}); }
}
let added = 0;
for (const [c, recs] of Object.entries(out)) {
  const byDay = {}; for (const r of recs) if (r.at) (byDay[day(r.at)] ||= []).push(r);
  for (const [d, rs] of Object.entries(byDay)) {
    const f = `${DIR}/${c}/${d}.json`; fs.mkdirSync(`${DIR}/${c}`, {recursive: true});
    let have = []; try { have = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    const m = new Map(have.map(r => [r.key, r])); const before = m.size; for (const r of rs) m.set(r.key, r); added += m.size - before;
    fs.writeFileSync(f, JSON.stringify([...m.values()].sort((a, b) => a.at - b.at)));
  }
}
fs.writeFileSync(`${DIR}/README.md`, `# Memebot research archive\n\nAppend-only copy of settled research records (comparison log cmp-v1, V3 shadow, skipped buys, PP2, exit shadow, pool wakes/probes, funded trades and positions). One file per collector per UTC day. Written hourly by .github/workflows/research-archive.yml from the public /state-all. Last run ${new Date().toISOString()}: ${added} new records.\n`);
console.log('added', added);
