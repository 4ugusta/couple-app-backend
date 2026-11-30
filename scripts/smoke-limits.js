// Smoke test for the sign-in limits (1 Dec 2026), against a throwaway database:
//   MONGODB_URI=mongodb://127.0.0.1:27031/pulse_smoke_limits JWT_SECRET=x node scripts/smoke-limits.js
// Locally there is no Caddy, so each request names its own address in X-Viewer-IP. Firebase is stubbed as in
// smoke-social.js. Exits non-zero on the first failure.
process.env.PORT = process.env.PORT || '3997';
process.env.UPSTASH_REDIS_REST_URL = '';
const uri = process.env.MONGODB_URI || '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  console.error('Refusing: MONGODB_URI must be a local database.');
  process.exit(1);
}
const assert = require('assert');
const mongoose = require('mongoose');

const push = require('../src/services/push');
push.isFirebaseInitialized = () => true;
push.verifyFirebaseIdToken = async (token) => (token.startsWith('good-token')
  ? { success: true, uid: 'g-9', email: 'g9@example.com', emailVerified: true, provider: 'google.com' }
  : { success: false, error: 'bad token' });

(async () => {
  require('../src/app');
  await new Promise((r) => setTimeout(r, 1500));
  const User = require('../src/models/User');
  await mongoose.connection.db.dropDatabase();
  await User.create({ name: 'Esha', email: 'esha@example.com', password: 'right-password', isVerified: true });
  const base = `http://127.0.0.1:${process.env.PORT}`;
  const post = async (path, body, ip) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-app-version': '9.9.9', 'x-viewer-ip': ip }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const login = (password, ip, email = 'esha@example.com') => post('/api/auth/login', { email, password }, ip);
  let r;

  // Right passwords never use up a limit.
  for (let i = 0; i < 15; i++) { r = await login('right-password', '10.0.0.1'); assert.equal(r.status, 200, `login ${i}`); }

  // 8 wrong passwords from one address lock that email at that address, even for the right password.
  for (let i = 0; i < 8; i++) { r = await login('wrong', '10.0.0.2'); assert.equal(r.status, 401); }
  r = await login('right-password', '10.0.0.2'); assert.equal(r.status, 429); assert.equal(r.json.code, 'TOO_MANY_TRIES');
  // The owner on another address is unaffected.
  r = await login('right-password', '10.0.0.3'); assert.equal(r.status, 200);

  // The owner has also signed in from five other places.
  for (let i = 1; i <= 5; i++) { r = await login('right-password', `10.3.0.${i}`); assert.equal(r.status, 200); }

  // 30 wrong passwords for one email spread over addresses lock the email for the hour, except from addresses the
  // account signed in from before: flooding an email cannot lock its owner out of where they usually sign in.
  for (let i = 0; i < 22; i++) { r = await login('wrong', `10.1.0.${i}`); assert.equal(r.status, 401, `spread ${i}`); }
  r = await login('right-password', '10.2.0.1'); assert.equal(r.status, 429);
  r = await login('wrong', '10.2.0.2'); assert.equal(r.status, 429);
  r = await login('right-password', '10.0.0.1'); assert.equal(r.status, 200, 'owner at a known address');
  r = await login('right-password', '10.0.0.3'); assert.equal(r.status, 200, 'owner at another known address');

  // Known addresses share a cap of 30 more wrong passwords an hour, so one email takes at most 60 in all.
  let known = 0;
  for (let i = 1; i <= 4; i++) {
    for (let j = 0; j < 8 && known < 30; j++, known++) { r = await login('wrong', `10.3.0.${i}`); assert.equal(r.status, 401, `known ${known}`); }
  }
  r = await login('wrong', '10.3.0.4'); assert.equal(r.status, 429, 'known-address cap');
  r = await login('right-password', '10.3.0.5'); assert.equal(r.status, 429, 'cap holds for every known address');

  // An address Caddy did not name is never remembered or known.
  const att = require('../src/services/attempts');
  att.remember('someone@example.com', 'socket:172.18.0.3');
  assert.equal(att.isKnown('someone@example.com', 'socket:172.18.0.3'), false);

  // Giving back a try removes exactly that try, never someone else's (security review, 1 Dec 2026).
  const attempts = require('../src/services/attempts');
  const a1 = attempts.note('unit'); const a2 = attempts.note('unit');
  attempts.forgive('unit', a1);
  assert.equal(attempts.tooMany('unit', 1), true); assert.equal(attempts.tooMany('unit', 2), false);
  attempts.forgive('unit', a1); assert.equal(attempts.tooMany('unit', 1), true, 'forgiving twice changes nothing');
  attempts.forgive('unit', a2); assert.equal(attempts.tooMany('unit', 1), false);

  // 60 wrong tries from one address, across emails, lock that address.
  for (let i = 0; i < 60; i++) { r = await login('wrong', '10.0.0.4', `nobody${i}@example.com`); assert.equal(r.status, 401, `ip ${i}`); }
  r = await login('wrong', '10.0.0.4', 'someone-else@example.com'); assert.equal(r.status, 429);

  // Sign-up: 20 an hour per address.
  for (let i = 0; i < 20; i++) {
    r = await post('/api/auth/register', { email: `new${i}@example.com`, password: 'a-password', name: 'New person' }, '10.0.0.5');
    assert.ok([201, 200].includes(r.status), `register ${i}: ${r.status} ${JSON.stringify(r.json)}`);
  }
  r = await post('/api/auth/register', { email: 'new99@example.com', password: 'a-password', name: 'New person' }, '10.0.0.5');
  assert.equal(r.status, 429);

  // Token sign-in: only tokens that fail count, 30 an hour per address.
  for (let i = 0; i < 5; i++) { r = await post('/api/auth/firebase-social', { firebaseIdToken: 'good-token-xxxxxxxxxxxxxxxx' }, '10.0.0.6'); assert.equal(r.status, 200); }
  for (let i = 0; i < 30; i++) { r = await post('/api/auth/firebase-social', { firebaseIdToken: 'bad-token-xxxxxxxxxxxxxxxxx' }, '10.0.0.6'); assert.equal(r.status, 401); }
  r = await post('/api/auth/firebase-social', { firebaseIdToken: 'good-token-xxxxxxxxxxxxxxxx' }, '10.0.0.6'); assert.equal(r.status, 429);
  r = await post('/api/auth/firebase-phone', { firebaseIdToken: 'good-token-xxxxxxxxxxxxxxxx', phone: '+910000000001' }, '10.0.0.6'); assert.equal(r.status, 429);

  console.log('smoke-limits: all checks passed');
  await mongoose.disconnect();
  process.exit(0);
})().catch((e) => { console.error('smoke-limits FAILED:', e.message); process.exit(1); });
