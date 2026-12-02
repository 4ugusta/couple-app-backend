const express = require('express');
const jwt = require('jsonwebtoken');
const { body, validationResult } = require('express-validator');
const User = require('../models/User');
const Status = require('../models/Status');
const { verifyFirebaseIdToken, isFirebaseInitialized } = require('../services/push');
const { auth } = require('../middleware/auth');
const { viewerIp, tooMany, note, forgive, remember, isKnown } = require('../services/attempts');

const router = express.Router();

// Limits on sign-in (1 Dec 2026). A wrong password counts against the email from that address (8 an hour), the
// email from anywhere (30 an hour, which slows guessing spread over many addresses) and the address (60 an
// hour); a right one gives back exactly its own try, so people signing in normally never meet a limit, even many
// of them behind one mobile carrier address. Once an email's 30 are used, only addresses that account signed in
// from in the last 30 days may keep trying (still 8 an hour each, and 30 an hour across all of them together), so
// flooding someone's email cannot lock them out of where they usually sign in, while one email still takes at
// most 60 wrong passwords an hour in all; phone, Google and Facebook stay open too. Sign-up is held to 20 an hour per
// address. Phone, Google and Facebook sign-in count only tokens that fail the check, 30 an hour per address.
const TOO_MANY = { error: 'Too many tries. Wait an hour, then try again, or sign in another way.', code: 'TOO_MANY_TRIES' };

// Generate tokens
const generateTokens = (userId) => {
  const accessToken = jwt.sign(
    { userId },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );

  const refreshToken = jwt.sign(
    { userId, type: 'refresh' },
    process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d' }
  );

  return { accessToken, refreshToken };
};

// Register with email
router.post('/register', [
  body('email').isEmail().normalizeEmail(),
  body('password').isLength({ min: 6 }),
  body('name').trim().isLength({ min: 2 }),
  body('phone').optional().isMobilePhone(),
  body('gender').optional().isIn(['male', 'female', 'other', 'prefer_not_to_say'])
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const regKey = `register-ip:${viewerIp(req)}`;
    if (tooMany(regKey, 20)) return res.status(429).json(TOO_MANY);
    note(regKey);

    const { email, password, name, phone, gender } = req.body;

    // Check if email already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    // Check if phone already exists (if provided)
    if (phone) {
      const existingPhone = await User.findOne({ phone });
      if (existingPhone) {
        return res.status(400).json({ error: 'Phone number already registered' });
      }
    }

    // Get default status
    const defaultStatus = await Status.findOne({ name: 'Available', isDefault: true });

    // Create user
    const userData = {
      email,
      password,
      name,
      isVerified: true, // Email users are verified by default
      currentStatus: defaultStatus?._id
    };
    if (phone) userData.phone = phone;
    if (gender) userData.gender = gender;

    const user = await User.create(userData);

    const tokens = generateTokens(user._id);

    res.status(201).json({
      message: 'Registration successful',
      user: {
        id: user._id,
        email: user.email,
        phone: user.phone,
        name: user.name,
        gender: user.gender,
        isPremium: user.isPremium
      },
      ...tokens
    });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: 'Registration failed' });
  }
});

// Login with email
router.post('/login', [
  body('email').isEmail().normalizeEmail(),
  body('password').exists()
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { email, password } = req.body;
    const ip = viewerIp(req);
    const keys = [`login:${email}:${ip}`, `login-ip:${ip}`, `login:${email}`];
    if (tooMany(keys[0], 8) || tooMany(keys[1], 60)) return res.status(429).json(TOO_MANY);
    if (tooMany(keys[2], 30)) {
      // The email's own 30 are used: only its known addresses go on, against a second cap of their own.
      keys[2] = `login-known:${email}`;
      if (!isKnown(email, ip) || tooMany(keys[2], 30)) return res.status(429).json(TOO_MANY);
    }
    const tries = keys.map(note);

    // Find user and include password
    const user = await User.findOne({ email }).select('+password');
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (!user.password) {
      return res.status(401).json({ error: 'Please login with your phone number' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    keys.forEach((k, i) => forgive(k, tries[i]));
    remember(email, ip);

    // Update last active
    user.lastActive = new Date();
    await user.save();

    const tokens = generateTokens(user._id);

    res.json({
      message: 'Login successful',
      user: {
        id: user._id,
        email: user.email,
        phone: user.phone,
        name: user.name,
        gender: user.gender,
        avatar: user.avatar,
        isPremium: user.isPremium
      },
      ...tokens
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Firebase Phone Authentication
// Verifies Firebase ID token and creates/logs in user
router.post('/firebase-phone', [
  body('firebaseIdToken').exists().withMessage('Firebase token is required'),
  body('phone').matches(/^\+[1-9]\d{6,14}$/).withMessage('Invalid phone number format'),
  body('name').optional().trim().isLength({ min: 2 }),
  body('gender').optional().isIn(['male', 'female', 'other', 'prefer_not_to_say'])
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      // Return first error in the expected format
      return res.status(400).json({ error: errors.array()[0].msg });
    }

    const { firebaseIdToken, phone, name, gender } = req.body;

    // Check if Firebase is configured
    if (!isFirebaseInitialized()) {
      return res.status(500).json({ error: 'Firebase not configured on server' });
    }

    const tokenKey = `token-ip:${viewerIp(req)}`;
    if (tooMany(tokenKey, 30)) return res.status(429).json(TOO_MANY);
    const tokenTry = note(tokenKey);

    // Verify Firebase ID token
    const firebaseResult = await verifyFirebaseIdToken(firebaseIdToken);
    if (!firebaseResult.success) {
      return res.status(401).json({ error: 'Invalid Firebase token' });
    }
    forgive(tokenKey, tokenTry);

    // Verify phone number matches
    if (firebaseResult.phone !== phone) {
      return res.status(401).json({ error: 'Phone number mismatch' });
    }

    // Find or create user
    let user = await User.findOne({ phone });
    let isNewUser = false;

    if (!user) {
      // New user - require name and gender
      if (!name) {
        return res.json({
          needsName: true,
          message: 'Name required for new users'
        });
      }

      const defaultStatus = await Status.findOne({ name: 'Available', isDefault: true });

      const userData = {
        phone,
        name,
        isVerified: true,
        firebaseUid: firebaseResult.uid,
        currentStatus: defaultStatus?._id
      };
      if (gender) userData.gender = gender;

      user = await User.create(userData);
      isNewUser = true;
    } else {
      // Existing user - update Firebase UID if not set
      if (!user.firebaseUid) {
        user.firebaseUid = firebaseResult.uid;
        await user.save();
      }
    }

    // Update last active
    user.lastActive = new Date();
    await user.save();

    const tokens = generateTokens(user._id);

    res.json({
      message: isNewUser ? 'Registration successful' : 'Login successful',
      isNewUser,
      user: {
        id: user._id,
        phone: user.phone,
        email: user.email,
        name: user.name,
        gender: user.gender,
        avatar: user.avatar,
        isPremium: user.isPremium
      },
      ...tokens
    });
  } catch (error) {
    console.error('Firebase phone auth error:', error);
    res.status(500).json({ error: 'Authentication failed' });
  }
});

// Google and Facebook sign-in (30 Nov 2026). The app signs in with Firebase, then sends the Firebase ID token here.
// The person is found by their Firebase account first. An existing account with the same email is linked only when
// the provider verified the email (Google does; Facebook does not) AND the account has no password. Email sign-up
// does not prove the address, so anyone could register someone else's email with a password and wait; linking
// that account to the real owner's Google sign-in would hand the squatter a working password into it (security
// review, 30 Nov 2026). Those people sign in with their password instead. New people are asked for a name and
// gender, as with phone sign-up.
// Apple joined on 1 Dec 2026 for the iPhone app (App Review asks for it next to Google). Apple verifies every
// email it hands over, including its private relay addresses, so it follows Google's linking rule.
const SOCIAL_PROVIDERS = ['google.com', 'facebook.com', 'apple.com'];
router.post('/firebase-social', [
  body('firebaseIdToken').isString().isLength({ min: 20 }).withMessage('Firebase token is required'),
  body('name').optional().trim().isLength({ min: 2, max: 60 }),
  body('gender').optional().isIn(['male', 'female', 'other', 'prefer_not_to_say'])
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: errors.array()[0].msg });
    }
    if (!isFirebaseInitialized()) {
      return res.status(500).json({ error: 'Firebase not configured on server' });
    }

    const { firebaseIdToken, name, gender } = req.body;
    const tokenKey = `token-ip:${viewerIp(req)}`;
    if (tooMany(tokenKey, 30)) return res.status(429).json(TOO_MANY);
    const tokenTry = note(tokenKey);
    const fb = await verifyFirebaseIdToken(firebaseIdToken);
    if (!fb.success) {
      return res.status(401).json({ error: 'Invalid Firebase token' });
    }
    forgive(tokenKey, tokenTry);
    if (!SOCIAL_PROVIDERS.includes(fb.provider)) {
      return res.status(400).json({ error: 'Use the phone or email sign-in for this account' });
    }
    const email = fb.email ? String(fb.email).toLowerCase() : undefined;

    let user = await User.findOne({ firebaseUid: fb.uid });
    if (!user && email) {
      const byEmail = await User.findOne({ email }).select('+password');
      if (byEmail) {
        if (!fb.emailVerified || byEmail.password || (byEmail.firebaseUid && byEmail.firebaseUid !== fb.uid)) {
          return res.status(409).json({
            error: 'This email already has a Pulse account. Sign in with your email and password instead.',
            code: 'EMAIL_IN_USE'
          });
        }
        byEmail.firebaseUid = fb.uid;
        byEmail.isVerified = true;
        user = byEmail;
      }
    }

    let isNewUser = false;
    if (!user) {
      if (!name) {
        return res.json({ needsName: true, suggestedName: fb.name || null, message: 'Name required for new users' });
      }
      const defaultStatus = await Status.findOne({ name: 'Available', isDefault: true });
      const userData = { name, isVerified: true, firebaseUid: fb.uid, currentStatus: defaultStatus?._id };
      if (email) userData.email = email;
      if (gender) userData.gender = gender;
      user = await User.create(userData);
      isNewUser = true;
    }

    user.lastActive = new Date();
    await user.save();
    const tokens = generateTokens(user._id);
    res.json({
      message: isNewUser ? 'Registration successful' : 'Login successful',
      isNewUser,
      user: {
        id: user._id,
        phone: user.phone,
        email: user.email,
        name: user.name,
        gender: user.gender,
        avatar: user.avatar,
        isPremium: user.isPremium
      },
      ...tokens
    });
  } catch (error) {
    console.error('Firebase social auth error:', error.message);
    res.status(500).json({ error: 'Authentication failed' });
  }
});

// Which sign-in buttons the app shows working (1 Dec 2026). Facebook Login waits on Meta's App Review; until
// FACEBOOK_LOGIN=on is set in the server's env, the app shows the Facebook button as coming soon. Flipping the
// env var (and redeploying) turns it on for every installed app, with no app update.
router.get('/providers', (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ google: true, apple: true, facebook: process.env.FACEBOOK_LOGIN === 'on' });
});

// Refresh token
router.post('/refresh-token', [
  body('refreshToken').exists()
], async (req, res) => {
  try {
    const { refreshToken } = req.body;

    const decoded = jwt.verify(
      refreshToken,
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET
    );

    if (decoded.type !== 'refresh') {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }

    const user = await User.findById(decoded.userId);
    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    const tokens = generateTokens(user._id);

    res.json({
      message: 'Token refreshed',
      ...tokens
    });
  } catch (error) {
    console.error('Refresh token error:', error);
    res.status(401).json({ error: 'Invalid refresh token' });
  }
});

// Get current user
router.get('/me', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .populate('currentStatus')
      .select('-password');

    res.json({ user });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Failed to get user' });
  }
});

// Update profile
router.put('/profile', auth, [
  body('name').optional().trim().isLength({ min: 2 }),
  body('avatar').optional().isURL(),
  body('phone').optional().isMobilePhone(),
  body('gender').optional().isIn(['male', 'female', 'other', 'prefer_not_to_say'])
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const updates = {};
    if (req.body.name) updates.name = req.body.name;
    if (req.body.avatar) updates.avatar = req.body.avatar;
    if (req.body.gender) updates.gender = req.body.gender;

    // Only allow setting phone if user doesn't have one
    if (req.body.phone) {
      const currentUser = await User.findById(req.user._id);
      if (currentUser.phone) {
        return res.status(400).json({ error: 'Phone number cannot be changed once set' });
      }
      // Check if phone already exists
      const existingPhone = await User.findOne({ phone: req.body.phone });
      if (existingPhone) {
        return res.status(400).json({ error: 'Phone number already registered' });
      }
      updates.phone = req.body.phone;
    }

    const user = await User.findByIdAndUpdate(
      req.user._id,
      updates,
      { new: true }
    ).select('-password');

    res.json({ user });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// Update FCM token
router.put('/fcm-token', auth, [
  body('fcmToken').exists()
], async (req, res) => {
  try {
    const { fcmToken } = req.body;

    await User.findByIdAndUpdate(req.user._id, { fcmToken, fcmSilentOk: req.body.silentOk === true });

    res.json({ message: 'FCM token updated' });
  } catch (error) {
    console.error('Update FCM token error:', error);
    res.status(500).json({ error: 'Failed to update FCM token' });
  }
});

// Logout (just for clearing FCM token)
router.post('/logout', auth, async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user._id, { fcmToken: null });
    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Logout failed' });
  }
});

module.exports = router;
