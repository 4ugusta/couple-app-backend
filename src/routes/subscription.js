const express = require('express');
const { body, validationResult } = require('express-validator');
const User = require('../models/User');
const { auth } = require('../middleware/auth');
const { verifySubscription, PACKAGE, PRODUCT, PLANS } = require('../services/play');
const { readTransaction, verifySignedData, signedAt, AppleError } = require('../services/apple');

/* Premium through Google Play Billing (30 Nov 2026; Stripe is gone, Play does not allow it for digital
 * features). Prices are Play's, shown to the buyer in their own currency: $4.99 a month or $39.99 a year
 * (Augusta: costs plus a 40% margin, or the current price if that is higher). The app buys through Play,
 * then posts the purchase token here; the server asks Google whether it is real and until when. */

const router = express.Router();

const FEATURES = [
  '5 more custom statuses',
  '5 more custom notifications',
  'Priority support'
];

async function refresh(user) {
  // A subscription past its expiry is asked about again: it may have renewed.
  if (user.playPurchaseToken && (!user.premiumUntil || user.premiumUntil < new Date())) {
    try {
      const v = await verifySubscription(user.playPurchaseToken);
      user.premiumUntil = v.expiry;
      user.isPremium = v.active;
      await user.save();
    } catch (e) {
      console.error('Play re-check failed:', e.message);
    }
  }
  // App Store renewals arrive as notifications (below); without one, Premium ends when the paid period does.
  if (user.appleOriginalTransactionId && user.isPremium && user.premiumUntil && user.premiumUntil < new Date()) {
    user.isPremium = false;
    await user.save();
  }
  return user;
}

router.get('/status', auth, async (req, res) => {
  try {
    const user = await refresh(await User.findById(req.user._id));
    res.json({ isPremium: Boolean(user.isPremium), until: user.premiumUntil, productId: user.playProductId });
  } catch (error) {
    console.error('Get subscription status error:', error);
    res.status(500).json({ error: 'Could not read your Premium status' });
  }
});

router.get('/plans', auth, (req, res) => {
  res.json({ packageName: PACKAGE, productId: PRODUCT, basePlans: PLANS, features: FEATURES });
});

router.post('/play/verify', auth, [
  body('purchaseToken').isString().isLength({ min: 10, max: 4096 }),
  body('productId').equals(PRODUCT)
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const v = await verifySubscription(req.body.purchaseToken);
    const owner = await User.findOne({ playPurchaseToken: req.body.purchaseToken, _id: { $ne: req.user._id } }).select('_id').lean();
    if (owner) return res.status(409).json({ error: 'This purchase belongs to another account' });
    const user = await User.findById(req.user._id);
    user.playPurchaseToken = req.body.purchaseToken;
    user.playProductId = req.body.productId;
    user.premiumUntil = v.expiry;
    user.isPremium = v.active;
    await user.save();
    res.json({ isPremium: user.isPremium, until: user.premiumUntil });
  } catch (error) {
    if (error.code === 'PLAY_NOT_CONFIGURED') return res.status(503).json({ error: 'Purchases cannot be checked right now. You have not been charged twice; try again shortly.' });
    if (error.code === 'PLAY_INVALID') return res.status(402).json({ error: 'Google Play did not confirm this purchase' });
    console.error('Play verify error:', error);
    res.status(500).json({ error: 'Could not confirm the purchase' });
  }
});

/* App Store (iPhone, 1 Dec 2026). The app posts the signed transaction StoreKit 2 gave it; it is checked against
 * Apple's root certificate in services/apple.js. One subscription belongs to one Pulse account. */
router.post('/apple/verify', auth, [body('jws').isString().isLength({ min: 100, max: 20000 })], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const t = readTransaction(req.body.jws);
    const owner = await User.findOne({ appleOriginalTransactionId: t.originalTransactionId, _id: { $ne: req.user._id } }).select('_id').lean();
    if (owner) return res.status(409).json({ error: 'This purchase belongs to another account' });
    const user = await User.findById(req.user._id);
    user.appleOriginalTransactionId = t.originalTransactionId;
    user.appleProductId = t.productId;
    user.premiumUntil = t.expiry;
    user.isPremium = t.active;
    await user.save();
    res.json({ isPremium: user.isPremium, until: user.premiumUntil });
  } catch (error) {
    if (error instanceof AppleError) return res.status(402).json({ error: 'The App Store did not confirm this purchase' });
    console.error('Apple verify error:', error);
    res.status(500).json({ error: 'Could not confirm the purchase' });
  }
});

/* App Store Server Notifications V2: Apple posts renewals, expiries and refunds here (set as the app's
 * subscription status URL). Each is a JWS from Apple; anything else is refused. Apple retries on any non-200. */
router.post('/apple/notifications', async (req, res) => {
  try {
    const signed = req.body && req.body.signedPayload;
    const n = verifySignedData(signed, signedAt(signed) || new Date());
    const info = n.data && n.data.signedTransactionInfo;
    if (!info) return res.json({ ok: true }); // e.g. TEST notifications carry no transaction
    const t = readTransaction(info);
    const user = await User.findOne({ appleOriginalTransactionId: t.originalTransactionId });
    if (user) {
      const ended = ['EXPIRED', 'REFUND', 'REVOKE', 'GRACE_PERIOD_EXPIRED'].includes(n.notificationType);
      user.premiumUntil = t.expiry;
      user.isPremium = ended ? false : t.active;
      await user.save();
    }
    res.json({ ok: true });
  } catch (error) {
    if (error instanceof AppleError) return res.status(400).json({ error: 'Not a notification from Apple' });
    console.error('Apple notification error:', error);
    res.status(500).json({ error: 'Try again' });
  }
});

module.exports = router;
