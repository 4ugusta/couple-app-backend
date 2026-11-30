const express = require('express');
const { body, validationResult } = require('express-validator');
const Connection = require('../models/Connection');
const Answer = require('../models/Answer');
const User = require('../models/User');
const { auth } = require('../middleware/auth');
const { sendToUser } = require('../config/socket');
const { sendPushNotification } = require('../services/push');
const { dayKey, closesAt, questionFor, streak } = require('../services/questions');

const router = express.Router();

/** The accepted connection for this request: the given id, or the user's partner. */
async function pairFor(userId, connectionId) {
  const mine = { $or: [{ userId }, { connectedUserId: userId }], status: 'accepted' };
  if (connectionId) return Connection.findOne({ _id: connectionId, ...mine });
  return Connection.findOne({ ...mine, type: 'partner' });
}

function otherId(conn, userId) {
  return conn.userId.toString() === userId.toString() ? conn.connectedUserId : conn.userId;
}

// Today's question, my answer, and the other answer only once I have answered.
router.get('/today', auth, async (req, res) => {
  try {
    const conn = await pairFor(req.user._id, req.query.connectionId);
    if (!conn) return res.status(404).json({ error: 'No connection to ask questions with yet' });
    const key = dayKey();
    const question = await questionFor(conn._id, key);
    if (!question) return res.status(503).json({ error: 'No questions loaded yet' });

    const answers = await Answer.find({ connectionId: conn._id, dayKey: key }).lean();
    const mine = answers.find(a => a.userId.toString() === req.user._id.toString());
    const theirs = answers.find(a => a.userId.toString() !== req.user._id.toString());
    const s = await streak(conn._id, key);

    res.json({
      connectionId: conn._id,
      dayKey: key,
      closesAt: closesAt(),
      question: { id: question._id, text: question.text, category: question.category },
      mine: mine ? { text: mine.text, at: mine.createdAt } : null,
      partner: theirs ? { answered: true, text: mine ? theirs.text : null, at: theirs.createdAt } : { answered: false },
      streak: s
    });
  } catch (error) {
    console.error('Get today question error:', error);
    res.status(500).json({ error: 'Could not load today\'s question' });
  }
});

// Answer today's question. Answers can be edited until midnight.
router.post('/today/answer', auth, [
  body('text').isString().trim().isLength({ min: 1, max: 600 }),
  body('connectionId').optional().isMongoId()
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const conn = await pairFor(req.user._id, req.body.connectionId);
    if (!conn) return res.status(404).json({ error: 'No connection to answer with yet' });
    const key = dayKey();
    const question = await questionFor(conn._id, key);
    if (!question) return res.status(503).json({ error: 'No questions loaded yet' });

    const existing = await Answer.findOne({ connectionId: conn._id, dayKey: key, userId: req.user._id });
    const saved = await Answer.findOneAndUpdate(
      { connectionId: conn._id, dayKey: key, userId: req.user._id },
      { $set: { text: req.body.text, questionId: question._id } },
      { upsert: true, new: true }
    );

    const partnerId = otherId(conn, req.user._id);
    const theirs = await Answer.findOne({ connectionId: conn._id, dayKey: key, userId: partnerId }).lean();

    // First answer of the day: tell the other person, with the next action inside the message.
    if (!existing) {
      const partner = await User.findById(partnerId).select('fcmToken').lean();
      const title = theirs ? `${req.user.name} answered too` : `${req.user.name} answered today's question`;
      const text = theirs ? 'Open Pulse to see both answers.' : 'Send yours to see what they said.';
      sendToUser(partnerId.toString(), 'question:answered', { connectionId: conn._id, dayKey: key });
      if (partner && partner.fcmToken) {
        sendPushNotification(partner.fcmToken, title, text, { type: 'question', connectionId: String(conn._id) }).catch(() => {});
      }
    }

    const s = await streak(conn._id, key);
    res.json({
      mine: { text: saved.text, at: saved.createdAt },
      partner: theirs ? { answered: true, text: theirs.text, at: theirs.createdAt } : { answered: false },
      streak: s
    });
  } catch (error) {
    console.error('Answer question error:', error);
    res.status(500).json({ error: 'Could not save your answer' });
  }
});

module.exports = router;
