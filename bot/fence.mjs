// Ownership fencing (MB-50 follow-up, ChatGPT 11:09 PM #17-18). Pure helpers shared by server.mjs and steady.mjs.
// Server side: may this bot copy (id + generation) trade this coin right now?
export function fenceCheck(bots, owners, id, gen, mint) {
  const b = bots.get(id);
  if (!b || !b.proc) return 'this bot is no longer running on the server';
  if (b.gen !== gen) return 'a newer copy of this bot owns it now (stale generation)';
  const o = owners.get(mint); if (o && o !== id) return `another bot (${o}) owns this coin`;
  return null;
}
// Bot side, asked right before signing and before a buy reserves cash. Buys fail CLOSED (no answer = no buy). Sells fail
// OPEN on a missing answer (a protective sell must never wait on the server) but stop when the server clearly says
// another bot or a newer copy owns the coin.
export async function fenceProblem(kind, {url, id, gen, mint, timeoutMs = 1500}) {
  if (!url) return null;
  try { const r = await fetch(`${url}?id=${encodeURIComponent(id || '')}&gen=${encodeURIComponent(gen || '')}&mint=${mint}`, {signal: AbortSignal.timeout(timeoutMs)});
    const j = await r.json(); return j.ok ? null : 'ownership check: ' + j.why; }
  catch (e) { return kind === 'sell' ? null : 'ownership could not be confirmed (server did not answer); the buy waits'; }
}
// Send claims (pool v2, ChatGPT 11:20 PM #19): a positive ownership answer is a CLAIM on the coin for `ttlMs`, covering the
// gap between the check and the send, and the bot's own pendingTx covers the time until the outcome is known. While a
// claim is live and its bot copy still runs with the same generation, the coin's ownership is NOT moved to another bot.
export function claim(claims, mint, id, gen, t, ttlMs = 90e3) { claims.set(mint, {id, gen, until: t + ttlMs}); }
export function applyClaims(owners, claims, bots, t) {
  const kept = [];
  for (const [mint, c] of claims) {
    const b = bots.get(c.id);
    if (c.until < t || !b || !b.proc || b.gen !== c.gen) { claims.delete(mint); continue; }
    if (owners.get(mint) !== c.id) { owners.set(mint, c.id); kept.push({mint, id: c.id}); }
  }
  return kept; // ownership transfers held back because a send is in flight
}
