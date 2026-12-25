const User = require('../models/User');
const Connection = require('../models/Connection');
const { tooMany, note } = require('./attempts');

/* Finding someone on Pulse (26 Dec 2026). The search used to put whatever was typed into a pattern match and
 * answer with the first person's name, phone and email, so one digit found a stranger. Now it takes a whole
 * number or a whole email, answers with the name and picture only, and counts tries. */

const MAX_SEARCHES = 30; // an hour, per account

/** The stored form is +<country code><number>. Returns the search for a typed number, or null if it is not whole. */
function phoneSearch(typed) {
  if (typeof typed !== 'string' || typed.length > 40) return null;
  const text = typed.trim();
  // A "+" that was not encoded arrives as a space, so what counts is the digits.
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length < 8 || digits.length > 15) return null;
  const whole = [`+${digits}`];
  // Typed without a country code: the full ten digits must match, with any country code in front.
  return digits.length === 10
    ? { $or: [{ phone: whole[0] }, { phone: { $regex: `^\\+\\d{1,3}${digits}$` } }] }
    : { phone: whole[0] };
}

function contactSearch({ phone, email }) {
  if (phone) return phoneSearch(phone);
  if (typeof email === 'string' && /^\S+@\S+\.\S+$/.test(email.trim())) return { email: email.trim().toLowerCase() };
  return null;
}

/**
 * Finds the one person with this whole number or email. Returns { status, error } or { user }. Two people with the
 * same ten digits in different countries count as nobody: the country code is needed to tell them apart.
 */
async function findPerson(me, contact) {
  const search = contactSearch(contact);
  if (!search) return { status: 400, error: 'Enter their whole phone number with the country code, or their email.' };
  const key = `people-search:${me._id}`;
  if (tooMany(key, MAX_SEARCHES)) return { status: 429, error: 'Too many searches. Wait an hour, then try again.' };
  note(key);
  const found = await User.find(search).select('name avatar').limit(2);
  if (found.length !== 1) return { status: 404, error: 'User not found' };
  const [user] = found;
  if (user._id.equals(me._id)) return { status: 400, error: 'Cannot search for yourself' };
  // Someone who blocked you, or whom you blocked, is not found.
  if (await Connection.exists({ ...between(me._id, user._id), status: 'blocked' })) return { status: 404, error: 'User not found' };
  return { user };
}

const between = (a, b) => ({ $or: [{ userId: a, connectedUserId: b }, { userId: b, connectedUserId: a }] });

module.exports = { findPerson, phoneSearch, between };
