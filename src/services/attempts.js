// Counting tries for anything someone could guess at (pairing codes, passwords) or hammer (sign-up, token sign-in).
// First written for pairing codes in the 30 Nov 2026 security review, shared with sign-in on 1 Dec 2026.
//
// One server, so memory is enough: a restart forgets the counts, which only ever helps a real person. The address
// is X-Viewer-IP, which Caddy sets from the forwarding chain it trusts only through CloudFront's ranges and which
// replaces any value a client sent (deploy/Caddyfile); a client-written X-Forwarded-For is never read.
const crypto = require('crypto');

const HOUR = 60 * 60 * 1000;
const KNOWN_FOR = 30 * 24 * HOUR;
const hits = new Map(); // key -> [{ t, id }]
const known = new Map(); // account -> Map(address hash -> last sign-in time)
let seq = 0;

const viewerIp = (req) => String(req.headers['x-viewer-ip'] || `socket:${req.socket.remoteAddress}`);

/** True when `key` already has `max` tries in the last hour. Also drops tries older than that. */
function tooMany(key, max) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((e) => now - e.t < HOUR);
  hits.set(key, recent);
  return recent.length >= max;
}

/**
 * Counts a try and returns its id. Count before the slow check (a lookup, a password hash), so tries sent at once
 * cannot all slip past.
 */
function note(key) {
  const id = ++seq;
  hits.set(key, [...(hits.get(key) || []), { t: Date.now(), id }]);
  return id;
}

/**
 * Gives back exactly the try `id`, for a try that turned out right. Never "the last one": with requests in flight
 * at once, the last entry can belong to someone else's failed guess (security review, 1 Dec 2026).
 */
const forgive = (key, id) => hits.set(key, (hits.get(key) || []).filter((e) => e.id !== id));

// Addresses an account has signed in from, kept as salted hashes (never the address itself) for 30 days. When
// someone floods an email with wrong passwords from many places, its owner can still sign in from where they
// usually do (security review, 1 Dec 2026).
const hashOf = (ip) => crypto.createHash('sha256').update(`${process.env.JWT_SECRET || 'pulse'}:${ip}`).digest('base64url');
// An address only counts when Caddy named it. Without X-Viewer-IP every request shares the container's socket
// address, so "socket:" addresses are never remembered or treated as known (security review, 1 Dec 2026).
const real = (ip) => !String(ip).startsWith('socket:');
function remember(account, ip) {
  if (!real(ip)) return;
  if (!known.has(account)) known.set(account, new Map());
  known.get(account).set(hashOf(ip), Date.now());
}
function isKnown(account, ip) {
  if (!real(ip)) return false;
  const seen = known.get(account)?.get(hashOf(ip));
  return Boolean(seen && Date.now() - seen < KNOWN_FOR);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (!v.some((e) => now - e.t < HOUR)) hits.delete(k);
  for (const [account, places] of known) {
    for (const [h, t] of places) if (now - t >= KNOWN_FOR) places.delete(h);
    if (!places.size) known.delete(account);
  }
}, HOUR).unref();

module.exports = { viewerIp, tooMany, note, forgive, remember, isKnown, HOUR };
