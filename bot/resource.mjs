// Resource manager v2 (MB-50, ChatGPT review Dec 3 10:33 PM CT). Pure logic, no I/O: bot/server.mjs feeds it readings.
//
// UNITS: everything here is MiB (1 MiB = 1,048,576 bytes) of the server PROCESS RSS (process.memoryUsage().rss), which
// includes every bot thread. The container limit is 2 GiB = 2,048 MiB (Render Standard). Render's own graph measures the
// container and reads about 80-100 MiB higher than RSS, so the limits below leave room for that gap.
//
// The v1 limits (Dec 3 9:35 PM) were written as decimal bytes (1.45e9 etc.). They are kept EXACTLY, now stated in MiB:
//   1.3e9 = 1,240 MiB, 1.45e9 = 1,383 MiB, 1.7e9 = 1,621 MiB, 1.85e9 = 1,764 MiB.
// ChatGPT's table used GiB (1.45 / 1.70 / 1.85 GiB = 1,485 / 1,741 / 1,894 MiB). Those are ~100-130 MiB HIGHER, i.e. less
// safe, so the measured v1 values stay; resume points use ChatGPT's gaps (0.10 / 0.20 / 0.25 GiB).
export const RES_VERSION = 'res-v2';
export const LIMIT_MIB = 2048;
export const L = {
  start:  1240, // idle screener/rotating bots start only below this
  //        restrict at   resume below (must stay below for `hold` ms, then drops ONE level)
  1: {at: 1383, resume: 1330, name: 'DISCOVERY LIMITED'},       // resume was 1280 (Dec 5: sat at ~1,290 for 20 min with 700 MiB free)       // no new idle bots, no promotions or swaps
  2: {at: 1621, resume: 1416, name: 'IDLE WORKLOAD REDUCED'},   // also pause one idle auto/bounce bot every 5 s
  3: {at: 1764, resume: 1508, name: 'NEW PURCHASES DEFERRED'},  // also new buys are deferred (re-checked fresh later)
  elevated: 1300, // NORMAL -> ELEVATED label only (no restriction)
  hold: 30e3,     // gradual resume: 30 s below the resume point per level
  window: 60e3,   // growth measured over the last 60 s
  fastMiBPerMin: 120, // mem-trim (Dec 5): was 60; the normal garbage-collection sawtooth (61-67 MiB/min) kept tripping DISCOVERY LIMITED at ~1,320 MiB with 700 MiB free. Growth faster than this counts as a climb: the level is chosen from the memory projected 60 s ahead
};
export const mib = bytes => bytes / 1048576;

// Least-squares slope over the window, MiB per minute.
export function growth(samples, t) {
  const s = samples.filter(x => t - x.t <= L.window);
  if (s.length < 4) return 0;
  const n = s.length, mt = s.reduce((a, x) => a + x.t, 0) / n, mv = s.reduce((a, x) => a + x.v, 0) / n;
  let num = 0, den = 0; for (const x of s) { num += (x.t - mt) * (x.v - mv); den += (x.t - mt) ** 2; }
  return den ? num / den * 60e3 : 0;
}
const levelFor = v => v >= L[3].at ? 3 : v >= L[2].at ? 2 : v >= L[1].at ? 1 : 0;

// One step of the state machine. st = {level, since, belowSince, samples:[{t,v}], peak}. Returns the new state plus a note.
// Restricting is immediate (actual or projected memory). Resuming is gradual: one level at a time, after `hold` ms below
// that level's resume point. Growth only ever ESCALATES early; it never delays a resume by itself.
export function step(st, rssMiB, t, src = 'process RSS', opts = {}) {
  const samples = st.samples.concat({t, v: rssMiB}).filter(x => t - x.t <= L.window);
  const slope = growth(samples, t);
  // mem-startup (Dec 5): no prediction in the first 10 min after a start (our own bots loading look like a fast climb
  // and froze the bot cap at its startup count); the absolute limits still apply.
  const projected = !opts.noPredict && slope > L.fastMiBPerMin ? rssMiB + slope : rssMiB; // where memory is heading in 60 s
  const want = Math.max(levelFor(rssMiB), levelFor(projected));
  let {level, since, belowSince} = st, note = null;
  let reason = null;
  if (want > level) { reason = levelFor(rssMiB) >= want ? (src === 'process RSS' ? 'absolute threshold' : 'container pressure') : 'predicted threshold (rapid allocation)';
    note = `restrict ${level} -> ${want} at ${rssMiB.toFixed(0)} MiB of ${src}: ${reason}` + (projected > rssMiB ? ` (climbing ${slope.toFixed(0)} MiB/min, heading for ${projected.toFixed(0)})` : ''); level = want; since = t; belowSince = 0; }
  else if (level > 0 && rssMiB < L[level].resume && projected < L[level].resume) {
    belowSince = belowSince || t;
    if (t - belowSince >= L.hold) { reason = 'recovery'; note = `resume ${level} -> ${level - 1} at ${rssMiB.toFixed(0)} MiB (below ${L[level].resume} for ${L.hold / 1e3} s)`; level--; since = t; belowSince = 0; }
  } else belowSince = 0;
  return {level, since, belowSince, samples, peak: Math.max(st.peak || 0, rssMiB), slope, projected, note, reason};
}
export const fresh = t => ({level: 0, since: t, belowSince: 0, samples: [], peak: 0});

// Dashboard state name. `recovering` = a restart in the last 10 min; `protectiveDegraded` = a sell or stop could not get
// its data or transaction slot in time (reported by the bots).
export function stateName({level, rssMiB, recovering, protectiveDegraded}) {
  if (protectiveDegraded) return 'PROTECTIVE EXECUTION DEGRADED';
  if (level > 0) return L[level].name;
  if (recovering) return 'RECOVERING';
  return rssMiB >= L.elevated ? 'ELEVATED' : 'NORMAL';
}

// Container memory (cgroup v2, else v1), read from the kernel files. workingSet = usage minus inactive file cache (what
// hosting platforms usually count; page cache the kernel can drop is excluded). null where the files are not readable.
import fs from 'node:fs';
const rd = f => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return null; } };
export function container() {
  let cur = rd('/sys/fs/cgroup/memory.current'), max = rd('/sys/fs/cgroup/memory.max'), stat = rd('/sys/fs/cgroup/memory.stat'), ev = rd('/sys/fs/cgroup/memory.events'), v = 2;
  if (cur == null) { cur = rd('/sys/fs/cgroup/memory/memory.usage_in_bytes'); max = rd('/sys/fs/cgroup/memory/memory.limit_in_bytes'); stat = rd('/sys/fs/cgroup/memory/memory.stat'); v = 1; }
  if (cur == null) return null;
  const st = {}; for (const l of (stat || '').split('\n')) { const [k, x] = l.split(' '); if (k) st[k] = +x; }
  const evs = {}; for (const l of (ev || '').split('\n')) { const [k, x] = l.split(' '); if (k) evs[k] = +x; }
  const inactive = st.inactive_file ?? st.total_inactive_file ?? 0, usage = +cur, lim = max && max !== 'max' && +max < 1e15 ? +max : null;
  return {v, usageMiB: mib(usage), workingSetMiB: mib(Math.max(0, usage - inactive)), limitMiB: lim ? mib(lim) : null, anonMiB: st.anon != null ? mib(st.anon) : st.total_rss != null ? mib(st.total_rss) : null, fileMiB: st.file != null ? mib(st.file) : st.total_cache != null ? mib(st.total_cache) : null, events: evs};
}
