const express = require('express');
const mongoose = require('mongoose');
const { body, validationResult } = require('express-validator');
const User = require('../models/User');
const Connection = require('../models/Connection');
const Answer = require('../models/Answer');
const { Heartbeat, Note, DateLike, DatePlan, Trip } = require('../models/Together');
const { auth } = require('../middleware/auth');
const { deleteFirebaseUser } = require('../services/push');

/* Account deletion, which Google Play requires both inside the app and at a public web address (30 Nov 2026).
 * In the app: Me, then Delete account, which calls DELETE /api/account and removes everything at once.
 * On the web: /account-deletion says how, and takes a request by phone or email for people who no longer have
 * the app; requests are kept in `deletionrequests` and handled within 7 days. */

const router = express.Router();

const DeletionRequest = mongoose.models.DeletionRequest || mongoose.model('DeletionRequest', new mongoose.Schema({
  contact: { type: String, required: true, trim: true, maxlength: 120 },
  note: { type: String, trim: true, maxlength: 500, default: '' },
  handledAt: { type: Date, default: null }
}, { timestamps: true }));

async function deleteEverything(userId) {
  const conns = await Connection.find({ $or: [{ userId }, { connectedUserId: userId }] }).select('_id').lean();
  const connIds = conns.map((c) => c._id);
  const models = Object.keys(mongoose.models);
  const byUser = async (name, field) => models.includes(name) && mongoose.model(name).deleteMany({ [field]: userId });
  await Promise.all([
    Answer.deleteMany({ $or: [{ userId }, { connectionId: { $in: connIds } }] }),
    Heartbeat.deleteMany({ connectionId: { $in: connIds } }),
    Note.deleteMany({ connectionId: { $in: connIds } }),
    DateLike.deleteMany({ connectionId: { $in: connIds } }),
    DatePlan.deleteMany({ connectionId: { $in: connIds } }),
    Trip.deleteMany({ $or: [{ userId }, { connectionId: { $in: connIds } }] }),
    byUser('Location', 'userId'),
    byUser('Cycle', 'userId'),
    byUser('Notification', 'senderId'),
    byUser('Notification', 'receiverId')
  ]);
  await Connection.deleteMany({ _id: { $in: connIds } });
  const user = await User.findById(userId).select('phone firebaseUid').lean();
  if (user?.firebaseUid) await deleteFirebaseUser(user.firebaseUid);
  if (user?.phone && models.includes('Otp')) await mongoose.model('Otp').deleteMany({ phone: user.phone });
  if (models.includes('Cycle')) await mongoose.model('Cycle').updateMany({ shareWith: userId }, { $pull: { shareWith: userId } });
  await User.updateMany({ 'locationSharing.shareWith': userId }, { $pull: { 'locationSharing.shareWith': userId } });
  await User.deleteOne({ _id: userId });
}

router.delete('/api/account', auth, async (req, res) => {
  try {
    await deleteEverything(req.user._id);
    res.json({ deleted: true });
  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({ error: 'Deleting did not finish. Try again to remove the rest.' });
  }
});

const PAGE = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Delete your Pulse account</title>
<style>
:root{--bg:#fbfbfd;--text:#1c1f2a;--text2:#5b6070;--line:#1c1f2a1f;--ink:#1c1f2a}
@media (prefers-color-scheme: dark){:root{--bg:#14161c;--text:#f2f3f6;--text2:#a8adba;--line:#f2f3f61f;--ink:#f2f3f6}}
body{margin:0;background:var(--bg);color:var(--text);font:17px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:640px;margin:0 auto;padding:48px max(20px,env(safe-area-inset-left,0px))}
h1{font-size:34px;line-height:1.1;letter-spacing:-.02em;margin:0 0 16px}h2{font-size:21px;margin:36px 0 8px}
p,li{color:var(--text2)}label{display:block;font-weight:600;margin:20px 0 8px}
input,textarea{width:100%;box-sizing:border-box;padding:12px 14px;border-radius:6px;border:0;box-shadow:inset 0 0 0 1px var(--line);font:inherit;background:transparent;color:var(--text)}
button{margin-top:20px;height:48px;padding:0 22px;border-radius:6px;border:0;background:var(--ink);color:var(--bg);font:600 16px system-ui,sans-serif;cursor:pointer}
</style></head><body><main>${body}</main></body></html>`;

// The page an invite link opens (plan v4 pairing, 30 Nov 2026). It names no one: the code alone pairs nothing,
// the person who made it still has to say yes in the app.
router.get('/pair/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12);
  const shown = /^[2-9A-HJKMNP-Z]{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : null;
  res.type('html').send(PAGE(`<h1>You were invited to Pulse</h1>
<p>Pulse is a private space for two people who are together: a heartbeat you can send, notes on each other's home
screen, dates you both want, and a question a day.</p>
<h2>To pair</h2>
<ol><li>Install Pulse from <a href="https://play.google.com/store/apps/details?id=com.sars.couple_app">Google Play</a> and sign up.</li>
<li>Open Pair with your person and choose Enter a code.</li>
${shown ? `<li>Enter <b style="letter-spacing:0.12em">${shown}</b></li>` : '<li>Enter the code you were sent.</li>'}</ol>
<p>Nothing is shared until you both say yes.</p>`));
});

router.get('/account-deletion', (req, res) => {
  res.type('html').send(PAGE(`<h1>Delete your Pulse account</h1>
<p>Pulse is made by 4UGUSTA Systems Private Limited. Deleting your account removes your profile, your pairings,
your statuses and moods, your shared location history, cycle data, daily question answers, notes, heartbeats,
date ideas and plans. It cannot be undone. Your person keeps nothing of yours: the space you shared is deleted
for both of you.</p>
<h2>In the app</h2>
<ol><li>Open Pulse and go to Me.</li><li>Choose Delete account and confirm.</li></ol>
<p>Everything is removed at once.</p>
<h2>Without the app</h2>
<p>Send the phone number or email you signed up with. We delete the account within 7 days and keep nothing,
apart from records the law requires (payments are held by Google Play, not by us).</p>
<form method="post" action="/account-deletion">
<label for="contact">Phone number or email</label><input id="contact" name="contact" required maxlength="120" autocomplete="email">
<label for="note">Anything we should know (optional)</label><textarea id="note" name="note" rows="3" maxlength="500"></textarea>
<button type="submit">Ask to delete my account</button></form>
<p>Questions: augusta@4ugusta-studio.com</p>`));
});

router.post('/account-deletion', [body('contact').isString().trim().isLength({ min: 5, max: 120 }), body('note').optional().isString().isLength({ max: 500 })], async (req, res) => {
  if (!validationResult(req).isEmpty()) return res.status(400).type('html').send(PAGE('<h1>Check the form</h1><p>Give the phone number or email you signed up with.</p><p><a href="/account-deletion">Back</a></p>'));
  try {
    await DeletionRequest.create({ contact: req.body.contact, note: req.body.note || '' });
    res.type('html').send(PAGE('<h1>Request received</h1><p>We will delete the account for that phone number or email within 7 days.</p>'));
  } catch (error) {
    console.error('Deletion request error:', error);
    res.status(500).type('html').send(PAGE('<h1>That did not go through</h1><p>Try again, or write to augusta@4ugusta-studio.com.</p>'));
  }
});

module.exports = router;
module.exports.deleteEverything = deleteEverything;
