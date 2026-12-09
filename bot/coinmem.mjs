// coinmem-v1 (owner Dec 9 1:37 PM CT, after RINGS lost twice on two different bots: "get rid of the duplicate and check
// others to make sure that doesn't happen again"). One loss memory per COIN, shared by every bot that ever trades it:
// the 6-hour loss pause, the "no re-buy until a lesson" lock, the loss reviews that lessons-v2 reads, the coin's tuned
// minimums, and its winning sales (which retire lessons). File: <STATE_ROOT>/coin-mem/<mint>.json (saved to the memory
// store like every other state file). Pure merge so two bots writing in turn never lose each other's records.
import fs from 'fs';

export const cmPath = (root, mint) => `${root}/coin-mem/${mint}.json`;
export function cmLoad(root, mint) { try { return JSON.parse(fs.readFileSync(cmPath(root, mint), 'utf8')); } catch (e) { return null; } }

// The loss memory held in one bot's state.
export function cmExtract(S, src) {
  return {
    lossLock: S?.lossLock ? {...S.lossLock, src} : null,
    lastLossAt: S?.lastLossAt || 0,
    reviews: (S?.reviews || []).filter(r => r && r.at).map(r => ({at: r.at, entry: r.entry ?? null, exit: r.exit ?? null, kind: r.kind ?? null, why: r.why ?? null, ctx: r.ctx || null, src})),
    wins: (S?.closed || []).filter(c => c && c.at && c.pnl > 0 && !c.partial).map(c => ({at: c.at, pnl: c.pnl, src})),
    tune: S?.tune ? {minConf: S.tune.minConf || 0, needBuyers: !!S.tune.needBuyers, minSwing: S.tune.minSwing || 0} : null,
  };
}

// Union of two memories: newest loss lock, latest loss time, every review/win once, stricter tuned minimums.
export function cmMerge(a, b) {
  a = a || {}; b = b || {};
  const uniq = (xs, key) => { const m = new Map(); for (const x of xs) if (x && x.at) m.set(key(x), x); return [...m.values()].sort((p, q) => p.at - q.at); };
  const locks = [a.lossLock, b.lossLock].filter(x => x && x.at).sort((p, q) => q.at - p.at || (q.changed ? 1 : 0) - (p.changed ? 1 : 0));
  const tunes = [a.tune, b.tune].filter(Boolean);
  return {
    lossLock: locks[0] || null,
    lastLossAt: Math.max(a.lastLossAt || 0, b.lastLossAt || 0),
    reviews: uniq([...(a.reviews || []), ...(b.reviews || [])], r => String(r.at)).slice(-30),
    wins: uniq([...(a.wins || []), ...(b.wins || [])], w => w.at + ':' + w.pnl).slice(-50),
    tune: tunes.length ? {minConf: Math.max(...tunes.map(t => t.minConf || 0)), needBuyers: tunes.some(t => t.needBuyers), minSwing: Math.max(...tunes.map(t => t.minSwing || 0))} : null,
  };
}

// Merge `add` into the coin's file (atomic rename). Returns the merged memory.
export function cmSave(root, mint, add) {
  if (!root || !mint) return null;
  fs.mkdirSync(`${root}/coin-mem`, {recursive: true});
  const p = cmPath(root, mint), m = {mint, ...cmMerge(cmLoad(root, mint), add), at: Date.now()};
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(m)); fs.renameSync(tmp, p);
  return m;
}
