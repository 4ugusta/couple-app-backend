const express = require('express');
const { body, validationResult } = require('express-validator');
const Connection = require('../models/Connection');
const User = require('../models/User');
const Cycle = require('../models/Cycle');
const { auth } = require('../middleware/auth');
const { sendToUser } = require('../config/socket');
const { sendPushNotification } = require('../services/push');
const { cacheConnections } = require('../middleware/cache');
const { CacheService } = require('../services/cache');
const { between } = require('../services/people');
const { Trip } = require('../models/Together');

const router = express.Router();

// Ending a connection ends what each shared with the other: cycle and location sharing are consent given to that
// person while connected. Without this, a removed or blocked partner kept getting her cycle updates (2 Dec 2026).
async function stopSharingBetween(a, b, connectionId) {
  await Promise.all([
    Trip.updateMany({ connectionId, endedAt: null }, { $set: { endedAt: new Date() } }),
    Cycle.updateMany({ userId: { $in: [a, b] } }, { $pull: { shareWith: { $in: [a, b] } } }),
    User.updateMany({ _id: { $in: [a, b] } }, { $pull: { 'locationSharing.shareWith': { $in: [a, b] } } }),
  ]);
}

// Get all connections (with caching)
router.get('/', auth, cacheConnections, async (req, res) => {
  try {
    const connections = await Connection.find({
      $or: [
        { userId: req.user._id, status: 'accepted' },
        { connectedUserId: req.user._id, status: 'accepted' }
      ]
    }).populate({
      path: 'userId connectedUserId',
      select: 'name avatar phone email gender currentStatus lastActive',
      populate: {
        path: 'currentStatus',
        select: 'name emoji'
      }
    });

    // Format connections
    const formattedConnections = connections.map(conn => {
      const isInitiator = conn.userId._id.toString() === req.user._id.toString();
      const otherUser = isInitiator ? conn.connectedUserId : conn.userId;

      return {
        id: conn._id,
        type: conn.type,
        status: conn.status,
        nickname: conn.nickname,
        user: {
          id: otherUser._id,
          name: otherUser.name,
          avatar: otherUser.avatar,
          phone: otherUser.phone,
          email: otherUser.email,
          gender: otherUser.gender,
          lastActive: otherUser.lastActive,
          status: otherUser.currentStatus ? {
            id: otherUser.currentStatus._id,
            name: otherUser.currentStatus.name,
            emoji: otherUser.currentStatus.emoji
          } : null
        },
        togetherSince: conn.togetherSince,
        createdAt: conn.createdAt
      };
    });

    res.json({ connections: formattedConnections });
  } catch (error) {
    console.error('Get connections error:', error);
    res.status(500).json({ error: 'Failed to get connections' });
  }
});

// Get pending connection requests
router.get('/pending', auth, async (req, res) => {
  try {
    const requests = await Connection.find({
      connectedUserId: req.user._id,
      status: 'pending'
    }).populate('userId', 'name avatar phone email');

    const formattedRequests = requests.map(req => ({
      id: req._id,
      type: req.type,
      user: {
        id: req.userId._id,
        name: req.userId.name,
        avatar: req.userId.avatar,
        phone: req.userId.phone
      },
      createdAt: req.createdAt
    }));

    res.json({ requests: formattedRequests });
  } catch (error) {
    console.error('Get pending requests error:', error);
    res.status(500).json({ error: 'Failed to get pending requests' });
  }
});

// Send connection request
// Who someone can be to you. Family and close friends work the same way (any number of them, each picks what
// the other sees); only a partner is limited to one (1 Dec 2026: family added at Augusta's ask).
const TYPES = ['partner', 'close_friend', 'family'];
const asWhat = (type) => ({ partner: 'as their partner', close_friend: 'as a close friend', family: 'as family' })[type] || 'on Pulse';

// One path for every pairing request, by search or by invite code: the same checks, the same notice.
// Returns [status, body].
async function createRequest(fromUser, userId, type) {
  if (userId === fromUser._id.toString()) return [400, { error: 'Cannot connect with yourself' }];
  const targetUser = await User.findById(userId);
  if (!targetUser) return [404, { error: 'User not found' }];
  // There can be one each way, so look at both.
  const existing = await Connection.find(between(fromUser._id, userId));
  const has = (status) => existing.some((c) => c.status === status);
  if (has('blocked')) return [400, { error: 'Cannot connect with this user' }];
  if (has('accepted')) return [400, { error: 'Already connected' }];
  if (has('pending')) return [400, { error: 'Request already pending' }];
  // "Not now" is not forever (26 Dec 2026: a second request used to fail for good). The person who was asked may
  // ask back at once; the one who asked waits a day.
  const refused = existing.filter((c) => c.status === 'rejected');
  if (refused.some((c) => c.userId.equals(fromUser._id) && Date.now() - c.updatedAt < 24 * 60 * 60 * 1000)) {
    return [400, { error: 'They said not now. You can ask again tomorrow.' }];
  }
  if (type === 'partner') {
    if (await Connection.hasPartner(fromUser._id)) return [400, { error: 'You already have a partner' }];
    if (await Connection.hasPartner(userId)) return [400, { error: 'This user already has a partner' }];
  }
  if (refused.length) await Connection.deleteMany({ _id: { $in: refused.map((c) => c._id) }, status: 'rejected' });
  const connection = await Connection.create({
    userId: fromUser._id,
    connectedUserId: userId,
    type,
    status: 'pending',
    initiatedBy: fromUser._id
  });
  sendToUser(userId.toString(), 'connection:request', {
    id: connection._id,
    type,
    createdAt: connection.createdAt,
    user: { id: fromUser._id, name: fromUser.name, avatar: fromUser.avatar }
  });
  if (targetUser.fcmToken) {
    await sendPushNotification(
      targetUser.fcmToken,
      'New connection request',
      `${fromUser.name} wants to add you ${asWhat(type)}`,
      { type: 'connection_request', connectionId: connection._id.toString() }
    ).catch(() => {});
  }
  return [201, { message: 'Connection request sent', connection: { id: connection._id, type: connection.type, status: connection.status } }];
}

router.post('/request', auth, [
  body('userId').isMongoId(),
  body('type').isIn(TYPES)
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const [status, out] = await createRequest(req.user, req.body.userId, req.body.type);
    res.status(status).json(out);
  } catch (error) {
    console.error('Send connection request error:', error);
    res.status(500).json({ error: 'Failed to send connection request' });
  }
});

// Invite codes: no 0/O/1/I/L, so a code read aloud or typed from a screen cannot be misread.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newCode = () => Array.from(require('crypto').randomBytes(6), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
const cleanCode = (c) => String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '');

// Your code, made on first use (?new=1 makes a fresh one, which retires the old).
router.get('/invite', auth, async (req, res) => {
  try {
    let user = await User.findById(req.user._id).select('inviteCode');
    if (!user.inviteCode || req.query.new === '1') {
      for (let i = 0; i < 8; i++) {
        try {
          user.inviteCode = newCode();
          await user.save();
          break;
        } catch (e) {
          if (e.code !== 11000 || i === 7) throw e; // a clash with someone else's code: try another
        }
      }
    }
    const base = `${req.protocol}://${req.get('host')}`;
    res.json({ code: user.inviteCode, link: `${base}/pair/${user.inviteCode}` });
  } catch (error) {
    console.error('Invite code error:', error);
    res.status(500).json({ error: 'Could not make an invite code. Try again.' });
  }
});

// Guessing codes (security review, 30 Nov 2026): at most 8 wrong codes an hour per account and 30 tries an hour
// per address (src/services/attempts.js).
const { viewerIp, tooMany, note, forgive } = require('../services/attempts');

// Entering or scanning someone's code sends them a request; they still have to say yes.
router.post('/redeem', auth, [
  body('code').isString().isLength({ min: 4, max: 20 }),
  body('type').optional().isIn(TYPES)
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const userKey = `redeem-fail:${req.user._id}`;
    const ipKey = `redeem-ip:${viewerIp(req)}`;
    if (tooMany(userKey, 8) || tooMany(ipKey, 30)) {
      return res.status(429).json({ error: 'Too many tries. Wait an hour, then try the code again.' });
    }
    // Count the try before the lookup, so tries sent at once cannot all slip past the check; a code that
    // matches gives the account its slot back.
    note(ipKey);
    const userTry = note(userKey);
    const owner = await User.findOne({ inviteCode: cleanCode(req.body.code) }).select('_id');
    if (!owner) {
      return res.status(404).json({ error: 'That code did not match anyone. Check it and try again.' });
    }
    forgive(userKey, userTry);
    // The reply names no one: the person learns who it is when they say yes.
    const [status, out] = await createRequest(req.user, owner._id.toString(), req.body.type || 'partner');
    res.status(status).json(out);
  } catch (error) {
    console.error('Redeem invite error:', error);
    res.status(500).json({ error: 'Could not send the request. Try again.' });
  }
});

// Accept connection request
router.put('/:connectionId/accept', auth, async (req, res) => {
  try {
    const { connectionId } = req.params;

    const connection = await Connection.findOne({
      _id: connectionId,
      connectedUserId: req.user._id,
      status: 'pending'
    });

    if (!connection) {
      return res.status(404).json({ error: 'Connection request not found' });
    }

    // If accepting partner, check if current user already has a partner
    if (connection.type === 'partner') {
      const hasPartner = await Connection.hasPartner(req.user._id);
      if (hasPartner) {
        return res.status(400).json({ error: 'You already have a partner' });
      }
    }

    connection.status = 'accepted';
    await connection.save();

    // Invalidate cache for both users
    await CacheService.invalidateConnectionPair(req.user._id.toString(), connection.userId.toString());

    // Get the requester
    const requester = await User.findById(connection.userId);

    // Notify requester
    sendToUser(connection.userId.toString(), 'connection:accepted', {
      id: connection._id,
      user: {
        id: req.user._id,
        name: req.user.name,
        avatar: req.user.avatar
      }
    });

    // Send push notification
    if (requester.fcmToken) {
      await sendPushNotification(
        requester.fcmToken,
        'Connection Accepted',
        `${req.user.name} accepted your connection request!`,
        { type: 'connection_accepted', connectionId: connection._id.toString() }
      );
    }

    res.json({
      message: 'Connection accepted',
      connection: {
        id: connection._id,
        type: connection.type,
        status: connection.status
      }
    });
  } catch (error) {
    console.error('Accept connection error:', error);
    res.status(500).json({ error: 'Failed to accept connection' });
  }
});

// Reject connection request
router.put('/:connectionId/reject', auth, async (req, res) => {
  try {
    const { connectionId } = req.params;

    const connection = await Connection.findOne({
      _id: connectionId,
      connectedUserId: req.user._id,
      status: 'pending'
    });

    if (!connection) {
      return res.status(404).json({ error: 'Connection request not found' });
    }

    connection.status = 'rejected';
    await connection.save();

    // Invalidate cache for both users
    await CacheService.invalidateConnectionPair(req.user._id.toString(), connection.userId.toString());

    res.json({ message: 'Connection rejected' });
  } catch (error) {
    console.error('Reject connection error:', error);
    res.status(500).json({ error: 'Failed to reject connection' });
  }
});

// Update connection nickname
router.put('/:connectionId/nickname', auth, [
  body('nickname').trim().isLength({ min: 1, max: 50 })
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { connectionId } = req.params;
    const { nickname } = req.body;

    const connection = await Connection.findOne({
      _id: connectionId,
      $or: [
        { userId: req.user._id },
        { connectedUserId: req.user._id }
      ],
      status: 'accepted'
    });

    if (!connection) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    connection.nickname = nickname;
    await connection.save();

    res.json({
      message: 'Nickname updated',
      connection: {
        id: connection._id,
        nickname: connection.nickname
      }
    });
  } catch (error) {
    console.error('Update nickname error:', error);
    res.status(500).json({ error: 'Failed to update nickname' });
  }
});

// The people you blocked.
router.get('/blocked', auth, async (req, res) => {
  try {
    const rows = await Connection.find({ status: 'blocked', blockedBy: req.user._id }).populate('userId connectedUserId', 'name avatar');
    res.json({
      blocked: rows.map((c) => {
        const other = c.userId?._id.equals(req.user._id) ? c.connectedUserId : c.userId;
        return { id: c._id, user: { id: other?._id, name: other?.name || 'Deleted account', avatar: other?.avatar || null } };
      })
    });
  } catch (error) {
    console.error('Get blocked error:', error);
    res.status(500).json({ error: 'Failed to get blocked people' });
  }
});

// Remove connection. For someone you blocked this lifts the block; the blocked person cannot.
router.delete('/:connectionId', auth, async (req, res) => {
  try {
    const { connectionId } = req.params;

    const connection = await Connection.findOneAndDelete({
      _id: connectionId,
      $and: [
        { $or: [{ userId: req.user._id }, { connectedUserId: req.user._id }] },
        { $or: [{ status: { $ne: 'blocked' } }, { blockedBy: req.user._id }] }
      ]
    });

    if (!connection) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    // Invalidate cache for both users
    const otherUserIdForCache = connection.userId.toString() === req.user._id.toString()
      ? connection.connectedUserId.toString()
      : connection.userId.toString();
    await stopSharingBetween(connection.userId, connection.connectedUserId, connection._id);
    await CacheService.invalidateConnectionPair(req.user._id.toString(), otherUserIdForCache);

    // Lifting a block tells nobody.
    if (connection.status === 'blocked') return res.json({ message: 'Block lifted' });

    // Notify other user
    const otherUserId = connection.userId.toString() === req.user._id.toString()
      ? connection.connectedUserId
      : connection.userId;

    sendToUser(otherUserId.toString(), 'connection:removed', {
      connectionId: connection._id
    });

    res.json({ message: 'Connection removed' });
  } catch (error) {
    console.error('Remove connection error:', error);
    res.status(500).json({ error: 'Failed to remove connection' });
  }
});

// Block user
router.put('/:connectionId/block', auth, async (req, res) => {
  try {
    const { connectionId } = req.params;

    const connection = await Connection.findOne({
      _id: connectionId,
      $or: [
        { userId: req.user._id },
        { connectedUserId: req.user._id }
      ]
    });

    if (!connection) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    // Whoever blocked first keeps it: blocking back must not let the other person lift it.
    if (connection.status === 'blocked') return res.json({ message: 'User blocked' });
    connection.status = 'blocked';
    connection.blockedBy = req.user._id;
    await connection.save();
    await stopSharingBetween(connection.userId, connection.connectedUserId, connection._id);

    // Invalidate cache for both users
    const otherUserIdBlock = connection.userId.toString() === req.user._id.toString()
      ? connection.connectedUserId.toString()
      : connection.userId.toString();
    await CacheService.invalidateConnectionPair(req.user._id.toString(), otherUserIdBlock);
    // The other phone drops the connection, exactly as when someone is removed. It is not told about the block.
    sendToUser(otherUserIdBlock, 'connection:removed', { connectionId: connection._id });

    res.json({ message: 'User blocked' });
  } catch (error) {
    console.error('Block user error:', error);
    res.status(500).json({ error: 'Failed to block user' });
  }
});

// Set the day you got together (either person in an accepted connection; not in the future).
router.patch('/:id/together-since', auth, [
  body('date').isISO8601()
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const date = new Date(req.body.date);
    if (date.getTime() > Date.now()) return res.status(400).json({ error: 'The date can not be in the future' });
    const conn = await Connection.findOne({
      _id: req.params.id,
      status: 'accepted',
      $or: [{ userId: req.user._id }, { connectedUserId: req.user._id }]
    });
    if (!conn) return res.status(404).json({ error: 'Connection not found' });
    conn.togetherSince = date;
    await conn.save();
    const otherUserId = conn.userId.toString() === req.user._id.toString() ? conn.connectedUserId : conn.userId;
    await CacheService.invalidateConnectionPair(req.user._id.toString(), otherUserId.toString());
    sendToUser(otherUserId.toString(), 'connection:updated', { id: conn._id, togetherSince: conn.togetherSince });
    res.json({ id: conn._id, togetherSince: conn.togetherSince });
  } catch (error) {
    console.error('Set together-since error:', error);
    res.status(500).json({ error: 'Could not save the date' });
  }
});

module.exports = router;
