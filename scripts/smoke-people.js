// Smoke test for finding people, blocking and asking again (26 Dec 2026), against a throwaway database:
//   MONGODB_URI=mongodb://127.0.0.1:27031/pulse_smoke_people JWT_SECRET=x node scripts/smoke-people.js
// Prints every check and exits non-zero if any failed.
process.env.PORT = process.env.PORT || '3996';
process.env.UPSTASH_REDIS_REST_URL = '';
const uri = process.env.MONGODB_URI || '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  console.error('Refusing: MONGODB_URI must be a local database.');
  process.exit(1);
}
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

let failed = 0;
const check = (name, ok, got) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (got ${JSON.stringify(got)})`}`);
};

(async () => {
  require('../src/app');
  await new Promise((r) => setTimeout(r, 1500));
  const User = require('../src/models/User');
  const Connection = require('../src/models/Connection');
  const { Trip } = require('../src/models/Together');
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User.syncIndexes(), Connection.syncIndexes()]);
  const make = (name, phone, email) => User.create({ name, phone, email, password: 'a-password-1', isVerified: true });
  const asha = await make('Asha', '+919000000001', 'asha@example.com');
  const ben = await make('Ben', '+14155550123', 'ben@example.com');
  const chen = await make('Chen', '+6581234567', 'chen@example.com');
  const dia = await make('Dia', '+919000000004', 'dia@example.com');
  const call = async (who, method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${process.env.PORT}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-app-version': '9.9.9', 'x-viewer-ip': `10.0.0.${String(who._id).slice(-2).charCodeAt(0)}`, authorization: `Bearer ${jwt.sign({ userId: who._id }, process.env.JWT_SECRET)}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const find = (who, q) => call(who, 'GET', `/users/search?${q}`);
  let r;

  // Finding someone needs their whole number or email. A piece of a number, or a pattern, finds nobody.
  for (const q of ['phone=1', 'phone=0001', 'phone=.*', 'phone=%5E%5C%2B91.*', 'phone=.', 'phone[]=1', 'email[]=ben@example.com']) {
    r = await find(dia, q);
    check(`"${q}" finds nobody`, r.status >= 400 && r.status < 500 && !r.json.user, r);
  }
  // The ways people do type a number, including "+" arriving as a space (the app does not encode it).
  for (const q of ['phone=%2B919000000001', 'phone=+919000000001', 'phone=%2B91 90000-00001', 'phone=919000000001', 'phone=9000000001', 'phone=09000000001', 'phone=00919000000001', 'email=Asha@example.com']) {
    r = await find(ben, q);
    check(`"${q}" finds Asha`, r.json.user?.name === 'Asha', r);
  }
  r = await find(ben, 'phone=%2B6581234567');
  check('a short country number is found', r.json.user?.name === 'Chen', r);
  check('the answer holds no number or email', r.json.user && !('phone' in r.json.user) && !('email' in r.json.user), r);
  r = await find(ben, 'phone=%2B14155550123');
  check('you cannot find yourself', !r.json.user, r);
  let last;
  for (let i = 0; i < 40; i++) last = await find(chen, `phone=%2B91900000${1000 + i}`);
  check('searching one number after another is stopped', last.status === 429, last);

  // A profile by id is for people you are connected to.
  r = await call(ben, 'GET', `/users/${asha._id}`);
  check('a stranger\'s profile is closed', r.status === 404, r);
  r = await call(asha, 'GET', '/users/not-an-id');
  check('a bad id is 404', r.status === 404, r);

  // "Not now", then asking again.
  r = await call(ben, 'POST', '/connections/request', { userId: asha._id, type: 'partner' });
  check('Ben asks Asha', r.status === 201, r);
  let id = r.json.connection.id;
  r = await call(asha, 'PUT', `/connections/${id}/reject`, {});
  check('Asha says not now', r.status === 200, r);
  r = await call(ben, 'POST', '/connections/request', { userId: asha._id, type: 'partner' });
  check('Ben is told to wait a day', r.status === 400 && /tomorrow/.test(r.json.error), r);
  r = await call(asha, 'POST', '/connections/request', { userId: ben._id, type: 'partner' });
  check('Asha, who said not now, may ask at once', r.status === 201, r);
  id = r.json.connection.id;
  r = await call(ben, 'PUT', `/connections/${id}/accept`, {});
  check('Ben says yes', r.status === 200, r);
  check('one connection is left', await Connection.countDocuments() === 1, await Connection.countDocuments());
  r = await call(ben, 'GET', `/users/${asha._id}`);
  check('a connected person\'s profile opens', r.json.user?.name === 'Asha', r);

  // Blocking.
  await Trip.create({ connectionId: id, userId: asha._id, label: 'Home', latitude: 10, longitude: 10, radius: 100 });
  r = await call(asha, 'PUT', `/connections/${id}/block`, {});
  check('Asha blocks Ben', r.status === 200, r);
  check('blocking ends the trip Ben was watching', await Trip.countDocuments({ endedAt: null }) === 0);
  r = await call(asha, 'GET', '/connections');
  check('Ben leaves her people', r.json.connections?.length === 0, r);
  r = await call(asha, 'GET', '/connections/blocked');
  check('Ben is on her blocked list', r.json.blocked?.[0]?.user?.name === 'Ben' && !('phone' in r.json.blocked[0].user), r);
  r = await call(ben, 'GET', '/connections/blocked');
  check('Ben is not told', r.json.blocked?.length === 0, r);
  r = await call(ben, 'DELETE', `/connections/${id}`);
  check('Ben cannot lift the block', r.status === 404, r);
  r = await call(ben, 'PUT', `/connections/${id}/block`, {});
  r = await call(ben, 'DELETE', `/connections/${id}`);
  check('nor by blocking back first', r.status === 404, r);
  r = await call(ben, 'POST', '/connections/request', { userId: asha._id, type: 'close_friend' });
  check('Ben cannot ask again', r.status === 400, r);
  r = await find(ben, 'phone=%2B919000000001');
  check('Ben cannot find her', r.status === 404, r);
  r = await call(asha, 'DELETE', `/connections/${id}`);
  check('Asha unblocks him', r.status === 200, r);
  r = await call(ben, 'POST', '/connections/request', { userId: asha._id, type: 'close_friend' });
  check('and he can ask again', r.status === 201, r);
  r = await call(asha, 'PUT', `/connections/${r.json.connection?.id}/block`, {});
  check('a request can be blocked too', r.status === 200, r);

  await mongoose.connection.db.dropDatabase();
  console.log(failed ? `${failed} FAILED` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
