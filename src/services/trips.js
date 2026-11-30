const { Trip } = require('../models/Together');
const User = require('../models/User');
const { otherId } = require('./pair');
const Connection = require('../models/Connection');
const { sendToUser } = require('../config/socket');
const { sendPushNotification } = require('./push');

/* Arrival alerts (plan v4, "Arriving"): every location update from a traveller with an open trip moves the
 * distance the other person sees, and the first update inside the radius ends the trip as arrived. The phone
 * sends updates only while a trip runs, from a foreground service, so the app needs no background location. */

function metresBetween(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// A trip that has heard nothing from the traveller's phone for 3 hours is over (1 Dec 2026): the phone died, was
// switched off or Android closed Pulse, and the other person should not watch a frozen distance forever. A phone
// that is not moving sends nothing (Pulse reports after 40 m of movement), so the window is long enough for a
// wait at a station. The app also restarts tracking itself when it opens with a trip still running.
const QUIET_FOR = 3 * 60 * 60 * 1000;
function endQuietTrips(userIds) {
  return Trip.updateMany(
    { userId: { $in: userIds }, endedAt: null, updatedAt: { $lt: new Date(Date.now() - QUIET_FOR) } },
    { $set: { endedAt: new Date() } }
  );
}

async function onLocation(user, latitude, longitude) {
  await endQuietTrips([user._id]);
  const trip = await Trip.findOne({ userId: user._id, endedAt: null });
  if (!trip) return null;
  const d = metresBetween(latitude, longitude, trip.latitude, trip.longitude);
  trip.lastDistance = d;
  const conn = await Connection.findById(trip.connectionId).lean();
  if (!conn) return null;
  const partnerId = otherId(conn, user._id);
  if (d <= trip.radius) {
    trip.arrivedAt = new Date();
    trip.endedAt = trip.arrivedAt;
    await trip.save();
    sendToUser(partnerId.toString(), 'trip:arrived', { from: user._id, label: trip.label, at: trip.arrivedAt });
    const partner = await User.findById(partnerId).select('fcmToken').lean();
    if (partner?.fcmToken) sendPushNotification(partner.fcmToken, `${user.name} arrived`, `At ${trip.label}.`, { type: 'trip_arrived' }).catch(() => {});
  } else {
    await trip.save();
    sendToUser(partnerId.toString(), 'trip:progress', { from: user._id, distance: d });
  }
  return { distance: d, arrived: Boolean(trip.arrivedAt) };
}

module.exports = { metresBetween, onLocation, endQuietTrips, QUIET_FOR };
