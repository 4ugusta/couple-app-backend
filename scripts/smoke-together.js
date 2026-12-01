// Smoke test for the 30 Nov 2026 server features against a throwaway database:
//   MONGODB_URI=mongodb://127.0.0.1:27031/pulse_smoke JWT_SECRET=x node scripts/smoke-together.js
// Starts the app, makes two paired users, and calls every new route. Exits non-zero on the first failure.
process.env.PORT = process.env.PORT || '3999';
process.env.UPSTASH_REDIS_REST_URL = '';
const assert = require('assert');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

(async () => {
  require('../src/app');
  await new Promise((r) => setTimeout(r, 1500));
  const User = require('../src/models/User');
  const Connection = require('../src/models/Connection');
  await mongoose.connection.db.dropDatabase();
  const a = await User.create({ name: 'Aarav', phone: '+910000000001', isVerified: true });
  const m = await User.create({ name: 'Meera', phone: '+910000000002', isVerified: true });
  await Connection.create({ userId: a._id, connectedUserId: m._id, type: 'partner', status: 'accepted', initiatedBy: a._id, togetherSince: new Date(Date.now() - 400 * 86400000) });
  const tok = (u) => jwt.sign({ userId: u._id.toString() }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const base = `http://127.0.0.1:${process.env.PORT}`;
  const call = async (u, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${tok(u)}`, 'content-type': 'application/json', 'x-app-version': '9.9.9' }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  };
  let r;
  r = await call(a, 'GET', '/api/together');
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.days, 400); assert.equal(r.json.partner.name, 'Meera');
  r = await call(a, 'PUT', '/api/together/mood', { key: 'missing_you' }); assert.equal(r.status, 200); assert.equal(r.json.mood.label, 'Missing you');
  r = await call(m, 'GET', '/api/together'); assert.equal(r.json.partner.mood.key, 'missing_you');
  r = await call(a, 'PUT', '/api/together/mood', { key: 'grumpy' }); assert.equal(r.status, 400);
  r = await call(a, 'POST', '/api/together/heartbeat', { pattern: [120, 80, 120, 600] }); assert.equal(r.status, 201);
  r = await call(a, 'POST', '/api/together/notes', { text: 'Thinking of you' }); assert.equal(r.status, 201);
  r = await call(a, 'POST', '/api/together/notes', {}); assert.equal(r.status, 400);
  r = await call(m, 'GET', '/api/together'); assert.equal(r.json.note.text, 'Thinking of you');
  r = await call(a, 'GET', '/api/together/ideas?filter=apart'); assert.equal(r.status, 200); assert.ok(r.json.ideas.every((i) => i.kind === 'apart'));
  // Every idea carries its picture, and the picture is served (1 Dec 2026).
  assert.ok(r.json.ideas.every((i) => /^\/media\/ideas\/[a-z0-9-]+\.jpg$/.test(i.image)), 'every idea has a picture');
  { const img = await fetch(base + r.json.ideas[0].image); assert.equal(img.status, 200); assert.match(img.headers.get('content-type'), /image\/jpeg/); assert.match(img.headers.get('cache-control') || '', /max-age=2592000/); }
  { const missing = await fetch(base + '/media/ideas/nope.jpg'); assert.equal(missing.status, 404); }
  r = await call(a, 'POST', '/api/together/ideas/stargaze/like', { liked: true }); assert.equal(r.json.match, false);
  r = await call(m, 'POST', '/api/together/ideas/stargaze/like', { liked: true }); assert.equal(r.json.match, true);
  r = await call(m, 'POST', '/api/together/ideas/picnic/like', { liked: true });
  r = await call(a, 'GET', '/api/together/ideas/matches'); assert.deepEqual(r.json.ideas.map((i) => i.id), ['stargaze']);
  r = await call(a, 'POST', '/api/together/ideas/nope/like', { liked: true }); assert.equal(r.status, 400);
  const at = new Date(Date.now() + 3 * 86400000).toISOString();
  r = await call(a, 'POST', '/api/together/plans', { title: 'Stargaze from two cities', at, ideaId: 'stargaze' }); assert.equal(r.status, 201);
  const planId = r.json.plan.id;
  r = await call(m, 'GET', '/api/together/plans'); assert.equal(r.json.plans.length, 1);
  r = await call(a, 'POST', '/api/together/plans', { title: 'Past', at: '2020-01-01T00:00:00Z' }); assert.equal(r.status, 400);
  r = await call(a, 'GET', '/api/together/story'); assert.equal(r.json.story.heartbeats, 1); assert.equal(r.json.story.notes, 1);
  r = await call(a, 'GET', '/api/together/export'); assert.equal(r.status, 200); assert.equal(r.json.notes[0].by, 'me');
  r = await call(m, 'DELETE', `/api/together/plans/${planId}`); assert.equal(r.status, 200);
  await User.updateOne({ _id: a._id }, { $set: { 'locationSharing.enabled': true } });
  r = await call(a, 'POST', '/api/together/trip', { label: 'Home', latitude: 28.6139, longitude: 77.2090, radius: 150 }); assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call(m, 'GET', '/api/together/trip'); assert.equal(r.json.theirs.label, 'Home');
  r = await call(a, 'POST', '/api/location/update', { latitude: 28.6239, longitude: 77.2090 }); assert.equal(r.status, 200, JSON.stringify(r.json)); assert.ok(r.json.trip.distance > 1000); assert.equal(r.json.trip.arrived, false);
  r = await call(a, 'POST', '/api/location/update', { latitude: 28.6140, longitude: 77.2091 }); assert.equal(r.json.trip.arrived, true);
  r = await call(a, 'GET', '/api/together/trip'); assert.equal(r.json.mine, null);
  // tripOpen tells the phone whether to keep tracking (1 Dec 2026).
  r = await call(a, 'POST', '/api/together/trip', { label: 'Cafe', latitude: 28.6139, longitude: 77.2090 }); assert.equal(r.status, 201);
  assert.ok(r.json.trip.updatedAt, 'trip carries its last update time');
  r = await call(a, 'POST', '/api/location/update', { latitude: 28.6339, longitude: 77.2090 }); assert.equal(r.json.tripOpen, true, JSON.stringify(r.json));
  r = await call(a, 'DELETE', '/api/together/trip'); assert.equal(r.json.ended, true);
  r = await call(a, 'POST', '/api/location/update', { latitude: 28.6339, longitude: 77.2090 }); assert.equal(r.json.tripOpen, false, JSON.stringify(r.json));
  // A trip that has heard nothing for over 3 hours is over, for both people.
  const { Trip } = require('../src/models/Together');
  r = await call(a, 'POST', '/api/together/trip', { label: 'Station', latitude: 28.6139, longitude: 77.2090 }); assert.equal(r.status, 201);
  await Trip.collection.updateOne({ userId: a._id, endedAt: null }, { $set: { updatedAt: new Date(Date.now() - 4 * 3600 * 1000) } });
  r = await call(m, 'GET', '/api/together/trip'); assert.notEqual(r.json.theirs?.label, 'Station', 'a quiet trip is not shown to the partner');
  r = await call(a, 'GET', '/api/together/trip'); assert.equal(r.json.mine, null, 'a quiet trip is over for the traveller');
  r = await call(a, 'GET', '/api/subscription/plans'); assert.equal(r.json.productId, 'pulse_premium');
  r = await call(a, 'POST', '/api/subscription/play/verify', { purchaseToken: 'x'.repeat(40), productId: 'pulse_premium' }); assert.equal(r.status, 503);
  r = await fetch(base + '/account-deletion'); assert.equal(r.status, 200); assert.ok((await r.text()).includes('Delete your Pulse account'));
  r = await call(m, 'DELETE', '/api/account'); assert.equal(r.status, 200);
  assert.equal(await User.countDocuments({ _id: m._id }), 0);
  assert.equal(await Connection.countDocuments({}), 0);
  r = await call(a, 'GET', '/api/together'); assert.equal(r.status, 404);
  // Invite codes (30 Nov 2026): a third person pairs with a fourth by code; both must say yes.
  const c3 = await User.create({ name: 'Kabir', phone: '+910000000003', isVerified: true });
  const c4 = await User.create({ name: 'Ira', phone: '+910000000004', isVerified: true });
  r = await call(c3, 'GET', '/api/connections/invite'); assert.equal(r.status, 200); assert.match(r.json.code, /^[2-9A-HJKMNP-Z]{6}$/);
  const code = r.json.code;
  r = await call(c3, 'GET', '/api/connections/invite'); assert.equal(r.json.code, code, 'same code on the second ask');
  r = await call(c3, 'POST', '/api/connections/redeem', { code }); assert.equal(r.status, 400, 'own code refused');
  r = await call(c4, 'POST', '/api/connections/redeem', { code: 'ZZZZZZ' }); assert.equal(r.status, 404);
  r = await call(c4, 'POST', '/api/connections/redeem', { code: code.slice(0, 3).toLowerCase() + ' ' + code.slice(3) }); assert.equal(r.status, 201, JSON.stringify(r.json)); assert.ok(!JSON.stringify(r.json).includes('Kabir'), 'the reply names no one');
  r = await call(c4, 'GET', '/api/together'); assert.equal(r.status, 404, 'nothing shared before a yes');
  r = await call(c3, 'GET', '/api/connections/pending'); assert.equal(r.json.requests.length, 1);
  r = await call(c3, 'PUT', `/api/connections/${r.json.requests[0].id}/accept`); assert.equal(r.status, 200);
  r = await call(c4, 'GET', '/api/together'); assert.equal(r.status, 200); assert.equal(r.json.partner.name, 'Kabir');
  // Family (1 Dec 2026): any number of them alongside a partner; the code redeemed as family makes a family request.
  const c6 = await User.create({ name: 'Maa', phone: '+910000000006', isVerified: true });
  r = await call(c6, 'POST', '/api/connections/redeem', { code, type: 'family' }); assert.equal(r.status, 201, JSON.stringify(r.json)); assert.equal(r.json.connection.type, 'family');
  r = await call(c3, 'GET', '/api/connections/pending'); assert.equal(r.json.requests.length, 1); assert.equal(r.json.requests[0].type, 'family');
  r = await call(c3, 'PUT', `/api/connections/${r.json.requests[0].id}/accept`); assert.equal(r.status, 200, 'family accepted while Kabir has a partner');
  r = await call(c3, 'GET', '/api/connections'); assert.deepEqual(r.json.connections.map((x) => x.type).sort(), ['family', 'partner']);
  r = await call(c6, 'GET', '/api/together'); assert.equal(r.status, 404, 'family get no couple space');
  r = await call(c6, 'POST', '/api/connections/redeem', { code, type: 'cousin' }); assert.equal(r.status, 400, 'unknown types refused');
  const c5 = await User.create({ name: 'Guess', phone: '+910000000005', isVerified: true });
  for (let i = 0; i < 8; i++) { r = await call(c5, 'POST', '/api/connections/redeem', { code: 'QQQQQ' + i }); assert.equal(r.status, 404); }
  r = await call(c5, 'POST', '/api/connections/redeem', { code }); assert.equal(r.status, 429, 'ninth try in the hour is refused');
  r = await fetch(base + '/pair/' + code); assert.equal(r.status, 200); const pairPage = await r.text(); assert.ok(pairPage.includes(code.slice(0, 3) + ' ' + code.slice(3))); assert.ok(!pairPage.includes('Kabir'), 'the page names no one');
  // App Store (1 Dec 2026): Apple's notifications reach the route without an app version; anything unsigned is refused.
  { const r2 = await fetch(base + '/api/subscription/apple/notifications', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ signedPayload: 'not.a.jws' }) });
    assert.equal(r2.status, 400, 'unsigned notification refused, not blocked by the version check'); }
  r = await call(a, 'POST', '/api/subscription/apple/verify', { jws: 'x'.repeat(120) }); assert.equal(r.status, 402, 'a made-up purchase is refused');
  console.log('smoke: all together, premium and deletion checks passed');
  await mongoose.connection.db.dropDatabase();
  process.exit(0);
})().catch((e) => { console.error('smoke FAILED:', e.message); process.exit(1); });
