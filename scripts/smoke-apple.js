// Smoke test for the App Store purchase check (services/apple.js, 1 Dec 2026). No Apple-signed transaction
// exists outside a real purchase, so it builds a chain of its own with openssl (root, intermediate and leaf, the
// lower two carrying Apple's marker OIDs), signs JWS payloads with the leaf, and checks every rule:
//   node scripts/smoke-apple.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const apple = require('../src/services/apple');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-apple-'));
const ossl = (...a) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' });
fs.writeFileSync(path.join(dir, 'ext.cnf'), `[int]\nbasicConstraints=critical,CA:true\n1.2.840.113635.100.6.2.1=DER:0500\n[leaf]\nbasicConstraints=critical,CA:false\n1.2.840.113635.100.6.11.1=DER:0500\n[plain]\nbasicConstraints=critical,CA:false\n`);
for (const k of ['root', 'int', 'leaf', 'plain']) ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${k}.key`);
ossl('req', '-x509', '-new', '-key', 'root.key', '-subj', '/CN=Test Root', '-days', '30', '-out', 'root.pem');
const sign = (k, ext, ca, cakey) => {
  ossl('req', '-new', '-key', `${k}.key`, '-subj', `/CN=Test ${k}`, '-out', `${k}.csr`);
  ossl('x509', '-req', '-in', `${k}.csr`, '-CA', `${ca}.pem`, '-CAkey', `${cakey}.key`, '-CAcreateserial', '-days', '10', '-extfile', 'ext.cnf', '-extensions', ext, '-out', `${k}.pem`);
};
sign('int', 'int', 'root', 'root');
sign('leaf', 'leaf', 'int', 'int');
sign('plain', 'plain', 'int', 'int');
const der = (k) => new crypto.X509Certificate(fs.readFileSync(path.join(dir, `${k}.pem`))).raw.toString('base64');
const root = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'root.pem')));

function jws(payload, { leaf = 'leaf', chain } = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', x5c: chain || [der(leaf), der('int'), der('root')] })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const key = crypto.createPrivateKey(fs.readFileSync(path.join(dir, `${leaf}.key`)));
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${h}.${p}.${sig}`;
}
const now = Date.now();
const good = { bundleId: 'com.sars.coupleApp', productId: 'com.sars.coupleApp.premium.yearly', originalTransactionId: '2000000123', expiresDate: now + 365 * 864e5, signedDate: now, environment: 'Sandbox' };
const bad = (fn, why) => assert.throws(fn, (e) => e instanceof apple.AppleError, why);

// A good transaction under the test root reads as active Premium.
const t = apple.readTransaction(jws(good), new Date(), root);
assert.equal(t.active, true); assert.equal(t.originalTransactionId, '2000000123'); assert.equal(t.productId, good.productId);
// Under the real Apple root the same chain is refused: only Apple can sign a purchase.
bad(() => apple.readTransaction(jws(good)), 'a chain that does not end in Apple root');
// Tampering with the payload breaks the signature.
const [h, , s] = jws(good).split('.');
bad(() => apple.readTransaction(`${h}.${Buffer.from(JSON.stringify({ ...good, expiresDate: now + 99e9 })).toString('base64url')}.${s}`, new Date(), root), 'edited payload');
// A leaf without Apple's App Store marker is refused, even when correctly signed.
bad(() => apple.readTransaction(jws(good, { leaf: 'plain' }), new Date(), root), 'leaf without the marker OID');
// Another app, another product, or an expired or refunded subscription.
bad(() => apple.readTransaction(jws({ ...good, bundleId: 'com.example.other' }), new Date(), root), 'other app');
bad(() => apple.readTransaction(jws({ ...good, productId: 'com.sars.coupleApp.coins' }), new Date(), root), 'other product');
assert.equal(apple.readTransaction(jws({ ...good, expiresDate: now - 1000 }), new Date(), root).active, false);
assert.equal(apple.readTransaction(jws({ ...good, revocationDate: now }), new Date(), root).active, false);
// Malformed input never throws anything but AppleError.
for (const junk of ['', 'a.b', 'x.y.z', null, 42]) bad(() => apple.verifySignedData(junk, new Date(), root), `junk ${junk}`);
// The bundled root is Apple Root CA G3.
const g3 = new crypto.X509Certificate(fs.readFileSync(path.join(__dirname, '..', 'src', 'certs', 'AppleRootCA-G3.cer')));
assert.equal(g3.fingerprint256, '63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79');
fs.rmSync(dir, { recursive: true, force: true });
console.log('smoke-apple: all checks passed');
