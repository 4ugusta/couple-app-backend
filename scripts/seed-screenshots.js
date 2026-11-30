// Demo data for the Play store screenshots (30 Nov 2026). Local only: it drops the database it is given.
//   MONGODB_URI=mongodb://127.0.0.1:27031/pulse_shots JWT_SECRET=x PORT=3000 node scripts/seed-screenshots.js
// Starts the API on PORT, makes Maya and Arjun (paired for about two years, both Premium so no ads show) with
// moods, a note with a doodle, heartbeats, matched date ideas, plans, months of daily answers, a cycle, shared
// locations and Arjun on his way home. Then keeps serving, so the emulator (10.0.2.2:PORT) can sign in as
// maya@pulse.example / pulse-demo-2026.
const uri = process.env.MONGODB_URI || '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  console.error('Refusing: MONGODB_URI must be a local database.');
  process.exit(1);
}
process.env.UPSTASH_REDIS_REST_URL = '';
const mongoose = require('mongoose');

const DAY = 86400000;
const ago = (d) => new Date(Date.now() - d * DAY);

(async () => {
  require('../src/app');
  await new Promise((r) => setTimeout(r, 1500));
  await mongoose.connection.db.dropDatabase();
  await new Promise((r) => setTimeout(r, 300));
  require('child_process').execFileSync('node', [require('path').join(__dirname, 'seed-questions.js')], { env: process.env, stdio: 'inherit' });
  const User = require('../src/models/User');
  const Connection = require('../src/models/Connection');
  const Answer = require('../src/models/Answer');
  const Location = require('../src/models/Location');
  const { Heartbeat, Note } = require('../src/models/Together');
  const { dayKey, shiftDay, questionFor } = require('../src/services/questions');
  const base = `http://127.0.0.1:${process.env.PORT}`;

  const call = async (token, method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', 'x-app-version': '2.2.0' },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    if (r.status >= 400) console.error(method, path, r.status, JSON.stringify(json).slice(0, 200));
    return json;
  };

  // Seed statuses exist once the app has started; give it a moment if not.
  // The app seeds the default statuses when it connects; the drop above removed them, so put them back.
  const Status = require('../src/models/Status');
  for (const [name, emoji] of [['Available', '🟢'], ['Busy', '🔴'], ['Do Not Disturb', '⛔']]) await Status.findOneAndUpdate({ name, isDefault: true }, { name, emoji, isDefault: true }, { upsert: true });

  const reg = async (name, email, gender) => {
    const j = await call(null, 'POST', '/api/auth/register', { name, email, password: 'pulse-demo-2026', gender });
    return { id: j.user.id || j.user._id, token: j.accessToken || j.token };
  };
  const maya = await reg('Maya', 'maya@pulse.example', 'female');
  const arjun = await reg('Arjun', 'arjun@pulse.example', 'male');
  const until = new Date(Date.now() + 300 * DAY);
  await User.updateMany({ _id: { $in: [maya.id, arjun.id] } }, { $set: { isVerified: true, isPremium: true, premiumUntil: until } });

  const conn = await Connection.create({
    userId: arjun.id, connectedUserId: maya.id, type: 'partner', status: 'accepted', initiatedBy: arjun.id,
    togetherSince: ago(731)
  });
  await User.updateOne({ _id: maya.id }, { $set: { locationSharing: { enabled: true, shareWith: [arjun.id] } } });
  await User.updateOne({ _id: arjun.id }, { $set: { locationSharing: { enabled: true, shareWith: [maya.id] } } });

  // Statuses and moods.
  const statuses = await Status.find({ isDefault: true }).lean();
  const st = (n) => statuses.find((s) => s.name === n)?._id?.toString();
  if (st('Available')) await call(maya.token, 'PUT', '/api/status/current', { statusId: st('Available') });
  if (st('Busy')) await call(arjun.token, 'PUT', '/api/status/current', { statusId: st('Busy') });
  await call(maya.token, 'PUT', '/api/together/mood', { key: 'happy' });
  await call(arjun.token, 'PUT', '/api/together/mood', { key: 'missing_you' });

  // History: heartbeats and notes over two years, then today's note with a doodle.
  const beats = [];
  for (let i = 0; i < 1240; i++) beats.push({ connectionId: conn._id, from: i % 2 ? maya.id : arjun.id, pattern: [120, 90, 120, 700], createdAt: ago(730 * Math.random()) });
  await Heartbeat.insertMany(beats.map((b) => ({ ...b, updatedAt: b.createdAt })), { timestamps: false }).catch((e) => console.error('beats', e.message));
  const notes = [];
  for (let i = 0; i < 86; i++) notes.push({ connectionId: conn._id, from: i % 2 ? maya.id : arjun.id, text: 'x', doodle: '', createdAt: ago(1 + 700 * Math.random()) });
  await Note.insertMany(notes.map((n) => ({ ...n, updatedAt: n.createdAt })), { timestamps: false }).catch((e) => console.error('notes', e.message));
  await call(arjun.token, 'POST', '/api/together/heartbeat', { pattern: [120, 90, 120, 700, 120, 90, 120] });
  const heart = 'M50 82 L30 64 L18 48 L17 34 L24 24 L36 21 L46 27 L50 34 L54 27 L64 21 L76 24 L83 34 L82 48 L70 64 L50 82';
  await call(arjun.token, 'POST', '/api/together/notes', { text: 'Dinner at 8? I am bringing the mango ice cream.', doodle: heart });

  // Date ideas: some matched, a few planned, the rest left to swipe.
  for (const id of ['stargaze', 'picnic', 'same-recipe', 'sunrise-call']) {
    await call(arjun.token, 'POST', `/api/together/ideas/${id}/like`, { liked: true });
    await call(maya.token, 'POST', `/api/together/ideas/${id}/like`, { liked: true });
  }
  const at = (days, h) => { const d = new Date(Date.now() + days * DAY); d.setHours(h, 0, 0, 0); return d.toISOString(); };
  await call(maya.token, 'POST', '/api/together/plans', { title: 'Stargaze from the roof', at: at(3, 21), ideaId: 'stargaze' });
  await call(arjun.token, 'POST', '/api/together/plans', { title: 'Picnic at Lodhi Garden', at: at(9, 11), ideaId: 'picnic' });
  const { DatePlan } = require('../src/models/Together');
  const past = ['Sunrise call', 'Cook the same recipe', 'Bookshop crawl', 'Dinner at our place', 'Film night'];
  await DatePlan.insertMany(Array.from({ length: 23 }, (_, i) => ({ connectionId: conn._id, title: past[i % past.length], at: ago(10 + i * 30), createdBy: i % 2 ? maya.id : arjun.id })))
    .catch((e) => console.error('past dates', e.message));

  // Daily questions: both answered on most of the last 140 days; today only Arjun has.
  const today = dayKey();
  const lines = ['The rain on our first trip.', 'Your laugh when the waiter got it wrong.', 'Sunday mornings with nowhere to be.', 'The way you hum while cooking.', 'That long walk after the wedding.'];
  const docs = [];
  for (let d = 1; d <= 140; d++) {
    if (d % 9 === 0) continue;
    const key = shiftDay(today, -d);
    const q = await questionFor(conn._id, key);
    if (!q) break;
    for (const u of [maya.id, arjun.id]) docs.push({ connectionId: conn._id, questionId: q._id, userId: u, dayKey: key, text: lines[(d + (u === maya.id ? 0 : 2)) % lines.length] });
  }
  await Answer.insertMany(docs).catch((e) => console.error('answers', e.message));
  await call(arjun.token, 'POST', '/api/questions/today/answer', { text: 'The night we got lost and found that tiny bookshop.' });

  // Cycle: two logged periods, the current one started 9 days ago; shared with Arjun.
  await call(maya.token, 'POST', '/api/cycle/period/log', { startDate: ago(65).toISOString(), endDate: ago(60).toISOString(), flow: 'medium' });
  await call(maya.token, 'POST', '/api/cycle/period/log', { startDate: ago(37).toISOString(), endDate: ago(32).toISOString(), flow: 'medium' });
  await call(maya.token, 'POST', '/api/cycle/period/log', { startDate: ago(9).toISOString(), endDate: ago(4).toISOString(), flow: 'light' });
  await call(maya.token, 'PUT', '/api/cycle/sharing', { shareWith: [arjun.id] });

  // Locations: Maya at home in Hauz Khas, Arjun 3 km away in Saket and on his way to her.
  await call(maya.token, 'POST', '/api/location/update', { latitude: 28.5494, longitude: 77.2001, placeName: 'Home', address: 'Hauz Khas, New Delhi' });
  await call(arjun.token, 'POST', '/api/together/trip', { label: 'Maya\'s place', latitude: 28.5494, longitude: 77.2001, radius: 150 });
  await call(arjun.token, 'POST', '/api/location/update', { latitude: 28.5245, longitude: 77.2066, placeName: 'Select Citywalk', address: 'Saket, New Delhi' });

  // A ping from Arjun.
  await call(arjun.token, 'POST', '/api/notifications/send/predefined', { receiverId: maya.id, templateId: 'thinking_of_you' });

  const story = await call(maya.token, 'GET', '/api/together/story');
  console.log('seeded; story', JSON.stringify(story.story || story).slice(0, 200));
  console.log(`serving on ${base}; sign in as maya@pulse.example / pulse-demo-2026`);
})().catch((e) => { console.error(e); process.exit(1); });
