// Smoke test for Google and Facebook sign-in (POST /api/auth/firebase-social, 30 Nov 2026), against a throwaway database:
//   MONGODB_URI=mongodb://127.0.0.1:27031/pulse_smoke JWT_SECRET=x node scripts/smoke-social.js
// Firebase is stubbed: a token is "test-token:" followed by the JSON the real check would return. Exits non-zero on
// the first failure.
process.env.PORT = process.env.PORT || '3998';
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
push.verifyFirebaseIdToken = async (token) => {
  if (!token.startsWith('test-token:')) return { success: false, error: 'bad token' };
  return { success: true, ...JSON.parse(token.slice('test-token:'.length)) };
};
const token = (claims) => 'test-token:' + JSON.stringify(claims);

(async () => {
  require('../src/app');
  await new Promise((r) => setTimeout(r, 1500));
  const User = require('../src/models/User');
  await mongoose.connection.db.dropDatabase();
  const existing = await User.create({ name: 'Esha', email: 'esha@example.com', password: 'a-long-password', isVerified: true });
  const base = `http://127.0.0.1:${process.env.PORT}`;
  const call = async (body) => {
    const r = await fetch(base + '/api/auth/firebase-social', { method: 'POST', headers: { 'content-type': 'application/json', 'x-app-version': '9.9.9' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const google = { uid: 'g-1', email: 'new@example.com', emailVerified: true, name: 'Nia Rao', provider: 'google.com' };
  let r;

  r = await call({ firebaseIdToken: token(google) });
  assert.equal(r.status, 200); assert.equal(r.json.needsName, true); assert.equal(r.json.suggestedName, 'Nia Rao');

  r = await call({ firebaseIdToken: token(google), name: 'Nia', gender: 'female' });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.isNewUser, true); assert.ok(r.json.accessToken);
  assert.equal(r.json.user.email, 'new@example.com'); assert.equal(r.json.user.gender, 'female');
  const niaId = r.json.user.id;

  r = await call({ firebaseIdToken: token(google) });
  assert.equal(r.status, 200); assert.equal(r.json.isNewUser, false); assert.equal(r.json.user.id, niaId);

  // Facebook does not verify emails: it must not take over an existing email account.
  r = await call({ firebaseIdToken: token({ uid: 'f-1', email: 'esha@example.com', emailVerified: false, provider: 'facebook.com' }), name: 'Esha', gender: 'female' });
  assert.equal(r.status, 409); assert.equal(r.json.code, 'EMAIL_IN_USE');

  // Even a verified Google email never links to an account with a password: email sign-up does not prove the
  // address, so that password may belong to someone who registered the email first.
  r = await call({ firebaseIdToken: token({ uid: 'g-2', email: 'Esha@Example.com', emailVerified: true, provider: 'google.com' }) });
  assert.equal(r.status, 409, JSON.stringify(r.json)); assert.equal(r.json.code, 'EMAIL_IN_USE');
  assert.equal((await User.findById(existing._id)).firebaseUid, undefined);

  // An account with that email and no password (say, made by an earlier sign-in) links to a verified Google email.
  const noPass = await User.create({ name: 'Ira', email: 'ira@example.com', isVerified: true });
  r = await call({ firebaseIdToken: token({ uid: 'g-4', email: 'ira@example.com', emailVerified: true, provider: 'google.com' }) });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.user.id, noPass._id.toString());
  assert.equal((await User.findById(noPass._id)).firebaseUid, 'g-4');

  // A second Google account with the same email cannot take over the now-linked account.
  r = await call({ firebaseIdToken: token({ uid: 'g-3', email: 'ira@example.com', emailVerified: true, provider: 'google.com' }) });
  assert.equal(r.status, 409);

  // Facebook without an email still works for a new person.
  r = await call({ firebaseIdToken: token({ uid: 'f-2', provider: 'facebook.com', name: 'Kabir' }), name: 'Kabir', gender: 'male' });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.isNewUser, true); assert.equal(r.json.user.email, undefined);

  // Apple (1 Dec 2026): a new person through a private relay address works like Google.
  r = await call({ firebaseIdToken: token({ uid: 'a-1', email: 'x7k2@privaterelay.appleid.com', emailVerified: true, provider: 'apple.com' }), name: 'Tara', gender: 'female' });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.isNewUser, true);

  // Phone and password tokens belong to their own routes; bad tokens are refused.
  r = await call({ firebaseIdToken: token({ uid: 'p-1', phone: '+910000000009', provider: 'phone' }), name: 'Pia' });
  assert.equal(r.status, 400);
  r = await call({ firebaseIdToken: 'not-a-real-token-at-all-xx' });
  assert.equal(r.status, 401);
  r = await call({});
  assert.equal(r.status, 400);

  // The providers switch: Facebook is off until FACEBOOK_LOGIN=on.
  const pr = await (await fetch(base + '/api/auth/providers', { headers: { 'x-app-version': '9.9.9' } })).json();
  assert.equal(pr.google, true); assert.equal(pr.facebook, process.env.FACEBOOK_LOGIN === 'on');

  console.log('smoke-social: all checks passed');
  await mongoose.disconnect();
  process.exit(0);
})().catch((e) => { console.error('smoke-social FAILED:', e.message); process.exit(1); });
