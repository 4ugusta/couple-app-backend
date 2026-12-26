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
  // The wait must hold against taking the refused request away, and against blocking and lifting the block.
  r = await call(ben, 'DELETE', `/connections/${id}`);
  check('Ben cannot take away a refused request', r.status === 404, r);
  await call(ben, 'PUT', `/connections/${id}/block`, {});
  await call(ben, 'DELETE', `/connections/${id}`);
  r = await call(ben, 'POST', '/connections/request', { userId: asha._id, type: 'partner' });
  check('Ben still waits after blocking and unblocking', r.status === 400 && /tomorrow/.test(r.json.error), r);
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
  await call(ben, 'PUT', `/connections/${id}/block`, {});
  await call(ben, 'DELETE', `/connections/${id}`);
  r = await call(asha, 'GET', '/connections/blocked');
  check('nor by blocking back and lifting that', r.json.blocked?.length === 1, r);
  await call(ben, 'PUT', `/connections/${id}/block`, {});
  r = await call(ben, 'POST', '/connections/request', { userId: asha._id, type: 'close_friend' });
  check('Ben cannot ask again', r.status === 400, r);
  r = await find(ben, 'phone=%2B919000000001');
  check('Ben cannot find her', r.status === 404, r);
  r = await call(ben, 'POST', '/users/check-contacts', { phones: ['+919000000001', '+6581234567'] });
  check('the contact check leaves her out too', r.json.users?.length === 1 && r.json.users[0].name === 'Chen', r);
  // Ben blocked back above. Each block stands until the person who made it lifts it.
  r = await call(asha, 'DELETE', `/connections/${id}`);
  check('Asha unblocks him', r.status === 200, r);
  r = await call(asha, 'POST', '/connections/request', { userId: ben._id, type: 'close_friend' });
  check('Ben\'s own block still holds', r.status === 400, r);
  r = await call(asha, 'DELETE', `/connections/${id}`);
  check('and Asha cannot lift his', r.status === 404, r);
  r = await call(ben, 'GET', '/connections/blocked');
  check('Asha is on his list', r.json.blocked?.length === 1 && r.json.blocked[0].user.name === 'Asha', r);
  r = await call(ben, 'DELETE', `/connections/${id}`);
  check('Ben lifts his own', r.status === 200, r);
  r = await call(ben, 'POST', '/connections/request', { userId: asha._id, type: 'close_friend' });
  check('and he can ask again', r.status === 201, r);
  r = await call(asha, 'PUT', `/connections/${r.json.connection?.id}/block`, {});
  check('a request can be blocked too', r.status === 200, r);

  // Blocks saved before each block had an owner: one with the old single owner, one with none.
  const oldBlock = async (a, b, extra) => (await Connection.collection.insertOne({ userId: a._id, connectedUserId: b._id, initiatedBy: a._id, type: 'family', status: 'blocked', createdAt: new Date(), updatedAt: new Date(), ...extra })).insertedId;
  const owned = await oldBlock(asha, chen, { blockedBy: asha._id });
  const unowned = await oldBlock(asha, dia, {});
  await call(chen, 'PUT', `/connections/${owned}/block`, {});
  await call(chen, 'DELETE', `/connections/${owned}`);
  check('an old block cannot be claimed and lifted before the owners are filled in', await Connection.countDocuments({ _id: owned, status: 'blocked' }) === 1);
  const { ownOldBlocks } = require('../src/services/connections');
  await ownOldBlocks();
  await ownOldBlocks(); // running it at every start changes nothing more
  await call(chen, 'PUT', `/connections/${owned}/block`, {});
  await call(chen, 'DELETE', `/connections/${owned}`);
  r = await call(asha, 'GET', '/connections/blocked');
  check('the old owner keeps the block, and can see it', r.json.blocked?.some((b) => b.user.name === 'Chen'), r);
  r = await call(asha, 'DELETE', `/connections/${owned}`);
  check('and can lift it', r.status === 200 && await Connection.countDocuments({ _id: owned }) === 0, r);
  await call(dia, 'DELETE', `/connections/${unowned}`);
  check('with no known owner, one person alone cannot end the block', await Connection.countDocuments({ _id: unowned, status: 'blocked' }) === 1);

  // Taking a waiting request back and sending it again must not ring someone's phone all day.
  for (let i = 0; i < 6; i++) {
    last = await call(chen, 'POST', '/connections/request', { userId: dia._id, type: 'family' });
    if (last.json.connection) await call(chen, 'DELETE', `/connections/${last.json.connection.id}`);
  }
  check('sending and taking back over and over is stopped', last.status === 429, last);
  // The same id written in capitals is the same person.
  r = await call(chen, 'POST', '/connections/request', { userId: String(dia._id).toUpperCase(), type: 'family' });
  check('writing the id another way does not start a new count', r.status === 429, r);
  r = await call(dia, 'POST', '/connections/request', { userId: String(dia._id).toUpperCase(), type: 'family' });
  check('you cannot connect with yourself, however the id is written', r.status === 400 && r.json.error === 'Cannot connect with yourself', r);

  await mongoose.connection.db.dropDatabase();
  console.log(failed ? `${failed} FAILED` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
