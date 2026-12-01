/* App Store purchases for the iPhone app (1 Dec 2026). StoreKit 2 gives the app a JWS that Apple signed: the
 * transaction itself, with the certificate chain in the header. It is checked here with no Apple key and no call
 * to Apple: the chain must end in Apple Root CA G3 (bundled, src/certs/AppleRootCA-G3.cer, SHA-256
 * 63:34:3A:BF...:91:79, downloaded from apple.com on Augusta's word), each certificate must sign the next and be
 * in date, the two below the root must carry Apple's App Store marker OIDs, and the leaf must have signed the JWS.
 * Then the payload must be for this app and one of the two Premium products. The same check reads App Store
 * Server Notifications (renewals, refunds), whose signedPayload is a JWS of the same kind. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BUNDLE_ID = 'com.sars.coupleApp';
const PRODUCTS = ['com.sars.coupleApp.premium.monthly', 'com.sars.coupleApp.premium.yearly'];
const ROOT = new crypto.X509Certificate(fs.readFileSync(path.join(__dirname, '..', 'certs', 'AppleRootCA-G3.cer')));
// Apple's markers: the App Store receipt signing leaf and the WWDR intermediate (Apple's own JWS libraries check
// these two).
const LEAF_OID = '1.2.840.113635.100.6.11.1';
const INTERMEDIATE_OID = '1.2.840.113635.100.6.2.1';

class AppleError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const b64url = (s) => Buffer.from(s, 'base64url');
const hasOid = (cert, oid) => cert.raw.includes(oidBytes(oid));

// DER encoding of an OID, to find the extension in the raw certificate (Node has no extension parser).
function oidBytes(oid) {
  const parts = oid.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const n of parts.slice(2)) {
    const stack = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return Buffer.from([0x06, out.length, ...out]);
}

/** Verifies an Apple-signed JWS and returns its payload, or throws AppleError('APPLE_INVALID'). */
// `trusted` is Apple's root in production; the smoke test passes a root of its own to exercise the checks.
function verifySignedData(jws, at = new Date(), trusted = ROOT) {
  if (typeof jws !== 'string') throw new AppleError('APPLE_INVALID', 'not a JWS');
  const [h, p, sig] = jws.split('.');
  if (!h || !p || !sig) throw new AppleError('APPLE_INVALID', 'not a JWS');
  let header;
  try { header = JSON.parse(b64url(h).toString('utf8')); } catch { throw new AppleError('APPLE_INVALID', 'bad header'); }
  if (header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length !== 3) throw new AppleError('APPLE_INVALID', 'bad header');
  let leaf, intermediate, root;
  try {
    [leaf, intermediate, root] = header.x5c.map((c) => new crypto.X509Certificate(Buffer.from(c, 'base64')));
  } catch { throw new AppleError('APPLE_INVALID', 'bad certificate'); }
  const inDate = (c) => new Date(c.validFrom) <= at && at <= new Date(c.validTo);
  if (!root.raw.equals(trusted.raw)) throw new AppleError('APPLE_INVALID', 'not Apple root');
  if (!intermediate.verify(trusted.publicKey) || !leaf.verify(intermediate.publicKey)) throw new AppleError('APPLE_INVALID', 'broken chain');
  if (!inDate(leaf) || !inDate(intermediate)) throw new AppleError('APPLE_INVALID', 'certificate out of date');
  if (!hasOid(leaf, LEAF_OID) || !hasOid(intermediate, INTERMEDIATE_OID)) throw new AppleError('APPLE_INVALID', 'not an App Store certificate');
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, b64url(sig));
  if (!ok) throw new AppleError('APPLE_INVALID', 'bad signature');
  try { return JSON.parse(b64url(p).toString('utf8')); } catch { throw new AppleError('APPLE_INVALID', 'bad payload'); }
}

/** A Premium transaction from the app: returns what it grants. */
function readTransaction(jws, at = new Date(), trusted = ROOT) {
  // The certificate dates are checked at the time Apple signed it, so a renewal record stays readable later.
  const t = verifySignedData(jws, signedAt(jws) || at, trusted);
  if (t.bundleId !== BUNDLE_ID || !PRODUCTS.includes(t.productId)) throw new AppleError('APPLE_INVALID', 'not a Pulse Premium transaction');
  const expiry = t.expiresDate ? new Date(t.expiresDate) : null;
  return {
    originalTransactionId: String(t.originalTransactionId),
    productId: t.productId,
    environment: t.environment,
    expiry,
    active: Boolean(expiry && expiry > new Date() && !t.revocationDate),
  };
}

function signedAt(jws) {
  try {
    const d = JSON.parse(b64url(jws.split('.')[1]).toString('utf8')).signedDate;
    return d ? new Date(d) : null;
  } catch { return null; }
}

module.exports = { verifySignedData, readTransaction, signedAt, AppleError, BUNDLE_ID, PRODUCTS, oidBytes };
