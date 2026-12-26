const Connection = require('../models/Connection');
const User = require('../models/User');
const Cycle = require('../models/Cycle');
const { Trip } = require('../models/Together');
const { CacheService } = require('./cache');
const { sendToUser } = require('../config/socket');

/* Ending a connection and blocking, in one place for the REST routes and GraphQL (26 Dec 2026). */

const WAIT = 24 * 60 * 60 * 1000;

/** True while the person who asked has to wait after a "not now". */
const mustWait = (c) => Date.now() - (c.refusedAt || c.updatedAt) < WAIT;

const mine = (me) => ({ $or: [{ userId: me }, { connectedUserId: me }] });
const other = (c, me) => String(c.userId.equals(me) ? c.connectedUserId : c.userId);

// Ending a connection ends what each shared with the other: cycle and location sharing are consent given to that
// person while connected. Without this, a removed or blocked partner kept getting her cycle updates (2 Dec 2026).
async function end(c, me) {
  const pair = [c.userId, c.connectedUserId];
  await Promise.all([
    Trip.updateMany({ connectionId: c._id, endedAt: null }, { $set: { endedAt: new Date() } }),
    Cycle.updateMany({ userId: { $in: pair } }, { $pull: { shareWith: { $in: pair } } }),
    User.updateMany({ _id: { $in: pair } }, { $pull: { 'locationSharing.shareWith': { $in: pair } } }),
  ]);
  await CacheService.invalidateConnectionPair(String(me), other(c, me));
  sendToUser(other(c, me), 'connection:removed', { connectionId: c._id });
}

/** Blocks the other person. Both can block; each block stands until the person who made it lifts it. */
async function block(me, id) {
  // A block with no known owner is not up for claiming: whoever claimed it could then lift it.
  const before = await Connection.findOneAndUpdate(
    { _id: id, $and: [mine(me), { $or: [{ status: { $ne: 'blocked' } }, { 'blockers.0': { $exists: true } }] }] },
    { $set: { status: 'blocked' }, $addToSet: { blockers: me } }
  );
  if (!before) return false;
  // The other phone drops the connection, exactly as when someone is removed. It is not told about the block.
  if (before.status !== 'blocked') await end(before, me);
  return true;
}

/** Lifts your own block, or ends a connection. Returns null when there is nothing here for you to remove. */
async function remove(me, id) {
  const c = await Connection.findOneAndUpdate(
    { _id: id, ...mine(me), status: 'blocked', blockers: me },
    { $pull: { blockers: me } },
    { new: true }
  );
  if (c) {
    const free = { _id: id, status: 'blocked', blockers: { $size: 0 } };
    // A "not now" from the last day outlives the block, or blocking and unblocking would skip the wait.
    if (c.refusedAt && mustWait(c)) await Connection.updateOne(free, { $set: { status: 'rejected' } });
    else await Connection.deleteOne(free);
    await CacheService.invalidateConnectionPair(String(me), other(c, me));
    return { lifted: true };
  }
  // The person who asked cannot take away a "not now": it holds their wait.
  const gone = await Connection.findOneAndDelete({
    _id: id,
    $or: [{ userId: me, status: { $in: ['pending', 'accepted'] } }, { connectedUserId: me, status: { $ne: 'blocked' } }],
  });
  if (!gone) return null;
  await end(gone, me);
  return { lifted: false };
}

/**
 * Gives every block saved before 26 Dec 2026 its owner; runs at each start and changes nothing the second time.
 * Where nobody wrote down who blocked, both own it, so neither can end it alone.
 */
async function ownOldBlocks() {
  await Connection.collection.updateMany(
    { status: 'blocked', 'blockers.0': { $exists: false } },
    [{ $set: { blockers: { $cond: [{ $ifNull: ['$blockedBy', false] }, ['$blockedBy'], ['$userId', '$connectedUserId']] } } }]
  );
}

module.exports = { block, remove, mustWait, ownOldBlocks };
