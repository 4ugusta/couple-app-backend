const express = require('express');
const { body } = require('express-validator');
const mongoose = require('mongoose');
const User = require('../models/User');
const Connection = require('../models/Connection');
const { findPerson, between } = require('../services/people');
const { tooMany, note } = require('../services/attempts');
const { auth } = require('../middleware/auth');
const { cacheUserById } = require('../middleware/cache');

const router = express.Router();

// Find someone by their whole phone number or email. Not cached: every search counts against the limit.
router.get('/search', auth, async (req, res) => {
  try {
    const { status, error, user } = await findPerson(req.user, req.query);
    if (error) return res.status(status).json({ error });
    res.json({ user });
  } catch (error) {
    console.error('Search user error:', error);
    res.status(500).json({ error: 'Search failed' });
  }
});

// Get user profile by ID (for connected users only)
const connectedOnly = async (req, res, next) => {
  const { userId } = req.params;
  try {
    if (mongoose.isValidObjectId(userId)) {
      if (req.user._id.equals(userId)) return next();
      if (await Connection.exists({ ...between(req.user._id, userId), status: 'accepted' })) return next();
    }
    res.status(404).json({ error: 'User not found' });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Failed to get user' });
  }
};
router.get('/:userId', auth, connectedOnly, cacheUserById, async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId)
      .populate('currentStatus')
      .select('name avatar currentStatus currentCustomStatus customStatuses lastActive');

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Get current status details
    let statusInfo = null;
    if (user.currentStatus) {
      statusInfo = {
        id: user.currentStatus._id,
        name: user.currentStatus.name,
        emoji: user.currentStatus.emoji,
        isDefault: user.currentStatus.isDefault
      };
    } else if (user.currentCustomStatus) {
      const customStatus = user.customStatuses.id(user.currentCustomStatus);
      if (customStatus) {
        statusInfo = {
          id: customStatus._id,
          name: customStatus.name,
          emoji: customStatus.emoji,
          isCustom: true
        };
      }
    }

    res.json({
      user: {
        id: user._id,
        name: user.name,
        avatar: user.avatar,
        status: statusInfo,
        lastActive: user.lastActive
      }
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Failed to get user' });
  }
});

// Check if phone numbers exist (for contact sync)
router.post('/check-contacts', auth, [
  body('phones').isArray()
], async (req, res) => {
  try {
    const { phones } = req.body;

    if (!phones || phones.length === 0) {
      return res.json({ users: [] });
    }

    // 100 numbers a request and 10 requests an hour, so an address book fits and a list of every number does not.
    const key = `check-contacts:${req.user._id}`;
    if (tooMany(key, 10)) return res.status(429).json({ error: 'Too many tries. Wait an hour, then try again.' });
    note(key);
    const limitedPhones = phones.filter((p) => typeof p === 'string').slice(0, 100);

    const users = await User.find({
      phone: { $in: limitedPhones },
      _id: { $ne: req.user._id }
    }).select('name avatar phone');

    // The same rule as search: someone who blocked you, or whom you blocked, is not found.
    const ids = users.map((u) => u._id);
    const blocked = await Connection.find({
      status: 'blocked',
      $or: [{ userId: req.user._id, connectedUserId: { $in: ids } }, { connectedUserId: req.user._id, userId: { $in: ids } }]
    }).select('userId connectedUserId');
    const hidden = new Set(blocked.flatMap((c) => [String(c.userId), String(c.connectedUserId)]));

    res.json({ users: users.filter((u) => !hidden.has(String(u._id))) });
  } catch (error) {
    console.error('Check contacts error:', error);
    res.status(500).json({ error: 'Failed to check contacts' });
  }
});

module.exports = router;
