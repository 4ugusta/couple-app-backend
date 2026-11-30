const Question = require('../models/Question');
const Answer = require('../models/Answer');

// Days run midnight to midnight in the pair's time zone. Until pairs store their own zone,
// PULSE_TZ sets it (default India).
const TZ = process.env.PULSE_TZ || 'Asia/Kolkata';

function dayKey(date = new Date(), tz = TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function shiftDay(key, days) {
  const [y, m, d] = key.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

/** The moment today's question closes: the next midnight in the time zone. */
function closesAt(now = new Date(), tz = TZ) {
  const today = dayKey(now, tz);
  const tomorrow = shiftDay(today, 1);
  // Find the UTC instant whose local date first equals tomorrow (scan by the hour; at most 26).
  let t = new Date(now.getTime());
  t.setUTCMinutes(0, 0, 0);
  for (let i = 0; i < 27; i++) {
    t = new Date(t.getTime() + 3600 * 1000);
    if (dayKey(t, tz) === tomorrow) {
      // step back minute by minute within the hour to the exact boundary
      let b = new Date(t.getTime() - 3600 * 1000);
      while (dayKey(b, tz) !== tomorrow) b = new Date(b.getTime() + 60 * 1000);
      return b;
    }
  }
  return t;
}

function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

/** Today's question for a pair: deterministic, different pairs get different questions. */
async function questionFor(connectionId, key) {
  const questions = await Question.find({ active: true }).sort({ order: 1 }).select('_id text category').lean();
  if (!questions.length) return null;
  const day = Math.floor(Date.parse(`${key}T00:00:00Z`) / 86400000);
  return questions[(day + hash(String(connectionId))) % questions.length];
}

/**
 * Days in a row both people answered, counting back from today (or from yesterday when today is
 * still open). One missed day a month is covered by a save (loss aversion told kindly: a busy day
 * costs nothing). Saves used are returned so the client can say so plainly.
 */
async function streak(connectionId, todayKey) {
  const rows = await Answer.aggregate([
    { $match: { connectionId } },
    { $group: { _id: '$dayKey', people: { $addToSet: '$userId' } } },
    { $match: { 'people.1': { $exists: true } } },
    { $sort: { _id: -1 } },
    { $limit: 400 }
  ]);
  const both = new Set(rows.map(r => r._id));
  let key = both.has(todayKey) ? todayKey : shiftDay(todayKey, -1);
  let count = 0;
  const savesUsed = [];
  const savedMonths = new Set();
  for (let i = 0; i < 400; i++) {
    if (both.has(key)) {
      count++;
    } else {
      const month = key.slice(0, 7);
      const prev = shiftDay(key, -1);
      // a save covers a single missed day, once per calendar month, inside a live streak
      if (count > 0 && !savedMonths.has(month) && both.has(prev)) {
        savedMonths.add(month);
        savesUsed.push(key);
      } else {
        break;
      }
    }
    key = shiftDay(key, -1);
  }
  return { days: count, savesUsed };
}

module.exports = { TZ, dayKey, shiftDay, closesAt, questionFor, streak };
