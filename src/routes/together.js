const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const User = require('../models/User');
const Answer = require('../models/Answer');
const { Heartbeat, Note, DateLike, DatePlan, Trip } = require('../models/Together');
const { metresBetween, endQuietTrips } = require('../services/trips');
const IDEAS = require('../data/dateIdeas');
const { auth } = require('../middleware/auth');
const { sendToUser } = require('../config/socket');
const { sendPushNotification, sendDataNotification } = require('../services/push');
const { pairFor, otherId, daysSince } = require('../services/pair');

/* What both phones share (plan v4, built 30 Nov 2026): mood, the held heartbeat, the note for the home-screen
 * widget, date ideas where only mutual likes show, planned dates, and the story with its export. Every route
 * works on the caller's partner connection, or the connection named by ?connectionId= / body.connectionId. */

const router = express.Router();

const MOODS = ['happy', 'calm', 'loved', 'busy', 'tired', 'missing_you', 'stressed', 'excited'];
const MOOD_LABEL = {
  happy: 'Happy', calm: 'Calm', loved: 'Loved', busy: 'Busy', tired: 'Tired',
  missing_you: 'Missing you', stressed: 'Stressed', excited: 'Excited'
};

function invalid(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({ errors: errors.array() });
  return true;
}

async function pairOr404(req, res) {
  const conn = await pairFor(req.user._id, req.query.connectionId || req.body?.connectionId);
  if (!conn) res.status(404).json({ error: 'Pair with your person first' });
  return conn;
}

function moodOut(m) {
  if (!m || !m.key) return null;
  if (m.until && m.until < new Date()) return null;
  return { key: m.key, label: MOOD_LABEL[m.key] || m.key, until: m.until, at: m.at };
}

async function tell(partnerId, event, payload, push, { silent = false } = {}) {
  sendToUser(partnerId.toString(), event, payload);
  if (!push) return;
  const partner = await User.findById(partnerId).select('fcmToken fcmSilentOk').lean();
  // A silent push goes only to app builds that ignore it in the foreground (see User.fcmSilentOk).
  if (partner?.fcmToken && (!silent || partner.fcmSilentOk)) push(partner.fcmToken).catch(() => {});
}

// Everything the Us screen shows, in one call.
router.get('/', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const partnerId = otherId(conn, req.user._id);
    const [me, partner, note, plans, story] = await Promise.all([
      User.findById(req.user._id).select('mood').lean(),
      User.findById(partnerId).select('name avatar mood lastActive').lean(),
      Note.findOne({ connectionId: conn._id, from: partnerId }).sort({ createdAt: -1 }).lean(),
      DatePlan.find({ connectionId: conn._id, at: { $gte: new Date(Date.now() - 6 * 3600 * 1000) } }).sort({ at: 1 }).limit(3).lean(),
      storyFor(conn)
    ]);
    res.json({
      connectionId: conn._id,
      togetherSince: conn.togetherSince || null,
      days: daysSince(conn.togetherSince),
      me: { mood: moodOut(me?.mood) },
      partner: partner ? { id: partner._id, name: partner.name, avatar: partner.avatar, mood: moodOut(partner.mood), lastActive: partner.lastActive } : null,
      note: note ? { text: note.text, doodle: note.doodle, at: note.createdAt } : null,
      plans: plans.map(planOut),
      story
    });
  } catch (error) {
    console.error('Together summary error:', error);
    res.status(500).json({ error: 'Could not load your space' });
  }
});

// Moods: set one (optionally until a time), or clear it with key null.
router.get('/moods', auth, (req, res) => res.json({ moods: MOODS.map((key) => ({ key, label: MOOD_LABEL[key] })) }));

router.put('/mood', auth, [
  body('key').custom((v) => v === null || MOODS.includes(v)),
  body('until').optional({ nullable: true }).isISO8601()
], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const mood = req.body.key ? { key: req.body.key, until: req.body.until ? new Date(req.body.until) : null, at: new Date() } : { key: null, until: null, at: new Date() };
    await User.updateOne({ _id: req.user._id }, { $set: { mood } });
    const out = moodOut(mood);
    // A silent push too, so their widget shows the mood while Pulse is closed (2 Dec 2026).
    await tell(otherId(conn, req.user._id), 'mood:changed', { from: req.user._id, mood: out }, (token) =>
      sendDataNotification(token, { type: 'mood', name: req.user.name || '', label: out?.label || '' }), { silent: true });
    res.json({ mood: out });
  } catch (error) {
    console.error('Set mood error:', error);
    res.status(500).json({ error: 'Could not save your mood' });
  }
});

// A held heartbeat: the press pattern goes to the other phone, which plays it back as haptics.
router.post('/heartbeat', auth, [
  body('pattern').isArray({ min: 1, max: 40 }),
  body('pattern.*').isInt({ min: 20, max: 4000 })
], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const partnerId = otherId(conn, req.user._id);
    const beat = await Heartbeat.create({ connectionId: conn._id, from: req.user._id, pattern: req.body.pattern });
    // FCM rejects a data key named `from` ("Invalid data payload key: from"), so the push names it `sender`.
    // The socket event keeps `from`; the app reads only type, name and pattern from the push (2 Dec 2026).
    await tell(partnerId, 'heartbeat', { from: req.user._id, pattern: beat.pattern, at: beat.createdAt }, (token) =>
      sendDataNotification(token, { type: 'heartbeat', sender: String(req.user._id), name: req.user.name || '', pattern: beat.pattern.join(',') }));
    res.status(201).json({ sent: true, at: beat.createdAt });
  } catch (error) {
    console.error('Heartbeat error:', error);
    res.status(500).json({ error: 'Could not send the heartbeat' });
  }
});

// A note for the other person's home-screen widget.
router.post('/notes', auth, [
  body('text').optional().isString().isLength({ max: 140 }),
  body('doodle').optional().isString().isLength({ max: 20000 })
], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const text = (req.body.text || '').trim();
    const doodle = req.body.doodle || '';
    if (!text && !doodle) return res.status(400).json({ error: 'Write something or draw something first' });
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const note = await Note.create({ connectionId: conn._id, from: req.user._id, text, doodle });
    const out = { text: note.text, doodle: note.doodle, at: note.createdAt, from: req.user._id };
    await tell(otherId(conn, req.user._id), 'note:new', out, (token) =>
      // The data carries the note itself, so the home-screen widget shows it while Pulse is closed (2 Dec 2026).
      sendPushNotification(token, `${req.user.name} left you a note`, text || 'A drawing, on your home screen.',
        { type: 'note', name: req.user.name || '', text: text.slice(0, 300), doodle: doodle ? '1' : '0' }));
    res.status(201).json({ note: out });
  } catch (error) {
    console.error('Note error:', error);
    res.status(500).json({ error: 'Could not send the note' });
  }
});

router.get('/notes', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const notes = await Note.find({ connectionId: conn._id }).sort({ createdAt: -1 }).limit(30).lean();
    res.json({ notes: notes.map((n) => ({ text: n.text, doodle: n.doodle, at: n.createdAt, mine: n.from.toString() === req.user._id.toString() })) });
  } catch (error) {
    console.error('Notes error:', error);
    res.status(500).json({ error: 'Could not load notes' });
  }
});

// Date ideas: the deck with my own swipe on each, filtered by kind or by free.
router.get('/ideas', auth, [query('filter').optional().isIn(['apart', 'together', 'home', 'free'])], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const mine = await DateLike.find({ connectionId: conn._id, userId: req.user._id }).lean();
    const swiped = new Map(mine.map((l) => [l.ideaId, l.liked]));
    const f = req.query.filter;
    const ideas = IDEAS.filter((i) => !f || (f === 'free' ? i.free : i.kind === f)).map((i) => ({ ...i, liked: swiped.has(i.id) ? swiped.get(i.id) : null }));
    res.json({ ideas });
  } catch (error) {
    console.error('Ideas error:', error);
    res.status(500).json({ error: 'Could not load date ideas' });
  }
});

router.post('/ideas/:id/like', auth, [param('id').isIn(IDEAS.map((i) => i.id)), body('liked').isBoolean()], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const ideaId = req.params.id;
    await DateLike.updateOne({ connectionId: conn._id, userId: req.user._id, ideaId }, { $set: { liked: req.body.liked } }, { upsert: true });
    let match = false;
    if (req.body.liked) {
      const partnerId = otherId(conn, req.user._id);
      match = Boolean(await DateLike.exists({ connectionId: conn._id, userId: partnerId, ideaId, liked: true }));
      if (match) {
        const idea = IDEAS.find((i) => i.id === ideaId);
        await tell(partnerId, 'ideas:match', { ideaId }, (token) =>
          sendPushNotification(token, 'You both want this one', `${idea.title}. Plan it in Pulse.`, { type: 'idea_match', ideaId }));
      }
    }
    res.json({ ideaId, liked: req.body.liked, match });
  } catch (error) {
    console.error('Like idea error:', error);
    res.status(500).json({ error: 'Could not save that' });
  }
});

// Ideas both people liked: the only likes either of them ever sees.
router.get('/ideas/matches', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const both = await DateLike.aggregate([
      { $match: { connectionId: conn._id, liked: true } },
      { $group: { _id: '$ideaId', people: { $addToSet: '$userId' } } },
      { $match: { 'people.1': { $exists: true } } }
    ]);
    const ids = new Set(both.map((b) => b._id));
    res.json({ ideas: IDEAS.filter((i) => ids.has(i.id)) });
  } catch (error) {
    console.error('Matches error:', error);
    res.status(500).json({ error: 'Could not load your matches' });
  }
});

function planOut(p) {
  return { id: p._id, title: p.title, ideaId: p.ideaId, at: p.at, createdBy: p.createdBy };
}

// Planned dates, counted down on both phones.
router.get('/plans', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const plans = await DatePlan.find({ connectionId: conn._id, at: { $gte: new Date(Date.now() - 6 * 3600 * 1000) } }).sort({ at: 1 }).lean();
    res.json({ plans: plans.map(planOut) });
  } catch (error) {
    console.error('Plans error:', error);
    res.status(500).json({ error: 'Could not load your plans' });
  }
});

router.post('/plans', auth, [
  body('title').isString().trim().isLength({ min: 1, max: 80 }),
  body('at').isISO8601(),
  body('ideaId').optional({ nullable: true }).isIn(IDEAS.map((i) => i.id))
], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const at = new Date(req.body.at);
    if (at < new Date(Date.now() - 60 * 1000)) return res.status(400).json({ error: 'Pick a time that has not passed' });
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const plan = await DatePlan.create({ connectionId: conn._id, createdBy: req.user._id, ideaId: req.body.ideaId || null, title: req.body.title, at });
    await tell(otherId(conn, req.user._id), 'plans:new', planOut(plan), (token) =>
      sendPushNotification(token, `${req.user.name} planned a date`, plan.title, { type: 'plan', planId: String(plan._id) }));
    res.status(201).json({ plan: planOut(plan) });
  } catch (error) {
    console.error('Create plan error:', error);
    res.status(500).json({ error: 'Could not save the plan' });
  }
});

router.delete('/plans/:id', auth, [param('id').isMongoId()], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const gone = await DatePlan.findOneAndDelete({ _id: req.params.id, connectionId: conn._id });
    if (!gone) return res.status(404).json({ error: 'That plan is not here' });
    sendToUser(otherId(conn, req.user._id).toString(), 'plans:removed', { id: req.params.id });
    res.json({ removed: true });
  } catch (error) {
    console.error('Delete plan error:', error);
    res.status(500).json({ error: 'Could not remove the plan' });
  }
});

// Our story: what the two of you have built, counted.
async function storyFor(conn) {
  const [answeredBoth, heartbeats, notes, dates] = await Promise.all([
    Answer.aggregate([
      { $match: { connectionId: conn._id } },
      { $group: { _id: '$dayKey', people: { $addToSet: '$userId' } } },
      { $match: { 'people.1': { $exists: true } } },
      { $count: 'n' }
    ]).then((r) => r[0]?.n || 0),
    Heartbeat.countDocuments({ connectionId: conn._id }),
    Note.countDocuments({ connectionId: conn._id }),
    DatePlan.countDocuments({ connectionId: conn._id, at: { $lt: new Date() } })
  ]);
  return { days: daysSince(conn.togetherSince), pairedOn: conn.createdAt, questionsAnsweredTogether: answeredBoth, heartbeats, notes, dates };
}

router.get('/story', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    res.json({ story: await storyFor(conn), togetherSince: conn.togetherSince || null });
  } catch (error) {
    console.error('Story error:', error);
    res.status(500).json({ error: 'Could not load your story' });
  }
});

// Everything the two of you made, as one file you keep: answers, notes, plans and the counts.
router.get('/export', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const [answers, notes, plans, story] = await Promise.all([
      Answer.find({ connectionId: conn._id }).sort({ dayKey: 1 }).populate('questionId', 'text').lean(),
      Note.find({ connectionId: conn._id }).sort({ createdAt: 1 }).lean(),
      DatePlan.find({ connectionId: conn._id }).sort({ at: 1 }).lean(),
      storyFor(conn)
    ]);
    const me = req.user._id.toString();
    const who = (id) => (id.toString() === me ? 'me' : 'them');
    res.setHeader('Content-Disposition', 'attachment; filename="pulse-our-story.json"');
    res.json({
      exportedAt: new Date(),
      togetherSince: conn.togetherSince || null,
      story,
      answers: answers.map((a) => ({ day: a.dayKey, question: a.questionId?.text || null, by: who(a.userId), text: a.text })),
      notes: notes.map((n) => ({ at: n.createdAt, by: who(n.from), text: n.text, hasDrawing: Boolean(n.doodle) })),
      dates: plans.map((p) => ({ at: p.at, title: p.title }))
    });
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ error: 'Could not build the export' });
  }
});

// Trips: "on my way to <label>". The other person sees the distance fall and hears when you arrive.
function tripOut(t) {
  if (!t) return null;
  return { id: t._id, label: t.label, latitude: t.latitude, longitude: t.longitude, radius: t.radius, startedAt: t.startedAt, arrivedAt: t.arrivedAt, distance: t.lastDistance, updatedAt: t.updatedAt };
}

router.post('/trip', auth, [
  body('label').isString().trim().isLength({ min: 1, max: 60 }),
  body('latitude').isFloat({ min: -90, max: 90 }),
  body('longitude').isFloat({ min: -180, max: 180 }),
  body('radius').optional().isInt({ min: 50, max: 2000 })
], async (req, res) => {
  try {
    if (invalid(req, res)) return;
    const conn = await pairOr404(req, res);
    if (!conn) return;
    await Trip.updateMany({ userId: req.user._id, endedAt: null }, { $set: { endedAt: new Date() } });
    const trip = await Trip.create({ connectionId: conn._id, userId: req.user._id, label: req.body.label, latitude: req.body.latitude, longitude: req.body.longitude, radius: req.body.radius || 150 });
    await tell(otherId(conn, req.user._id), 'trip:started', { from: req.user._id, trip: tripOut(trip) }, (token) =>
      sendPushNotification(token, `${req.user.name} is on the way`, `Heading to ${trip.label}. You will hear when they arrive.`, { type: 'trip', tripId: String(trip._id) }));
    res.status(201).json({ trip: tripOut(trip) });
  } catch (error) {
    console.error('Start trip error:', error);
    res.status(500).json({ error: 'Could not start the trip' });
  }
});

router.get('/trip', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const partnerId = otherId(conn, req.user._id);
    await endQuietTrips([req.user._id, partnerId]);
    const [mine, theirs] = await Promise.all([
      Trip.findOne({ userId: req.user._id, endedAt: null }).lean(),
      Trip.findOne({ userId: partnerId, connectionId: conn._id, $or: [{ endedAt: null }, { arrivedAt: { $gte: new Date(Date.now() - 3600 * 1000) } }] }).sort({ createdAt: -1 }).lean()
    ]);
    res.json({ mine: tripOut(mine), theirs: tripOut(theirs) });
  } catch (error) {
    console.error('Get trip error:', error);
    res.status(500).json({ error: 'Could not load the trip' });
  }
});

router.delete('/trip', auth, async (req, res) => {
  try {
    const conn = await pairOr404(req, res);
    if (!conn) return;
    const r = await Trip.updateMany({ userId: req.user._id, endedAt: null }, { $set: { endedAt: new Date() } });
    if (r.modifiedCount) sendToUser(otherId(conn, req.user._id).toString(), 'trip:ended', { from: req.user._id });
    res.json({ ended: r.modifiedCount > 0 });
  } catch (error) {
    console.error('End trip error:', error);
    res.status(500).json({ error: 'Could not end the trip' });
  }
});

module.exports = router;
module.exports.MOODS = MOODS;
