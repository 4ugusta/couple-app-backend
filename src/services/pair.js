const Connection = require('../models/Connection');

/** The accepted connection for this request: the given id, or the user's partner. */
async function pairFor(userId, connectionId) {
  const mine = { $or: [{ userId }, { connectedUserId: userId }], status: 'accepted' };
  if (connectionId) return Connection.findOne({ _id: connectionId, ...mine });
  return Connection.findOne({ ...mine, type: 'partner' });
}

function otherId(conn, userId) {
  return conn.userId.toString() === userId.toString() ? conn.connectedUserId : conn.userId;
}

/** Whole days since a date, counted in calendar days (a pair together since today has been together 0 days). */
function daysSince(date, now = new Date()) {
  if (!date) return null;
  const a = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const b = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.max(0, Math.round((b - a) / 86400000));
}

module.exports = { pairFor, otherId, daysSince };
