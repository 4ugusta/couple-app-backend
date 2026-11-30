// Counting tries for anything someone could guess at (pairing codes, passwords) or hammer (sign-up, token sign-in).
// First written for pairing codes in the 30 Nov 2026 security review, shared with sign-in on 1 Dec 2026.
//
// One server, so memory is enough: a restart forgets the counts, which only ever helps a real person. The address
// is X-Viewer-IP, which Caddy sets from the forwarding chain it trusts only through CloudFront's ranges and which
// replaces any value a client sent (deploy/Caddyfile); a client-written X-Forwarded-For is never read.
const HOUR = 60 * 60 * 1000;
const hits = new Map();

const viewerIp = (req) => String(req.headers['x-viewer-ip'] || `socket:${req.socket.remoteAddress}`);

/** True when `key` already has `max` tries in the last hour. Also drops tries older than that. */
function tooMany(key, max) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < HOUR);
  hits.set(key, recent);
  return recent.length >= max;
}

/** Counts a try. Count before the slow check (a lookup, a password hash), so tries sent at once cannot all slip past. */
const note = (key) => hits.set(key, [...(hits.get(key) || []), Date.now()]);

/** Gives the last try back, for a try that turned out right. */
const forgive = (key) => hits.set(key, (hits.get(key) || []).slice(0, -1));

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (!v.some((t) => now - t < HOUR)) hits.delete(k);
}, HOUR).unref();

module.exports = { viewerIp, tooMany, note, forgive, HOUR };
