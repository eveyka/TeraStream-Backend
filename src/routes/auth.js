const express = require('express');
const router = express.Router();
const axios = require('axios');
const { auth, db, isMock } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { incrementStat } = require('../utils/stats');

const FIREBASE_API_KEY = process.env.FIREBASE_WEB_API_KEY || '';

// 1. POST /api/auth/register
// Registers a new user
router.post('/register', async (req, res) => {
  const { email, password, username } = req.body;

  if (!email || !password || !username) {
    return res.status(400).json({ status: 'error', message: 'Email, password, and username are required.' });
  }

  try {
    let uid;
    
    if (isMock) {
      // Use mock user creation
      const mockUser = await auth.createUser({ email, displayName: username });
      uid = mockUser.uid;
    } else {
      // Create user in Firebase Auth
      const userRecord = await auth.createUser({
        email,
        password,
        displayName: username
      });
      uid = userRecord.uid;
    }

    // Save profile details to Firestore
    const userProfile = {
      uid,
      username,
      email,
      avatarUrl: `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(username)}`,
      role: email === 'jupiterbania472@gmail.com' ? 'admin' : 'user', // default role
      joinedAt: new Date(),
      status: 'active',
      stats: {
        streamsCount: 0,
        downloadsCount: 0
      }
    };

    await db.collection('users').doc(uid).set(userProfile);
    await incrementStat('totalUsers', 1);

    res.status(201).json({
      status: 'success',
      message: 'User registered successfully.',
      data: { uid, username, email }
    });
  } catch (error) {
    console.error('[Auth API] Register error:', error.message);
    res.status(400).json({ status: 'error', message: error.message });
  }
});

// 2. POST /api/auth/login
// Logs in user and returns a token
router.post('/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ status: 'error', message: 'Email and password are required.' });
  }

  try {
    if (isMock) {
      // Mock validation
      const users = await db.collection('users').get();
      let matchedUser = null;
      users.forEach(doc => {
        const u = doc.data();
        if (u.email === email) matchedUser = u;
      });

      if (!matchedUser) {
        // Create mock user if doesn't exist to ease onboarding
        const mockUid = `mock-uid-${Date.now()}`;
        matchedUser = {
          uid: mockUid,
          username: email.split('@')[0],
          email,
          avatarUrl: `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(email)}`,
          role: (email.includes('admin') || email === 'jupiterbania472@gmail.com') ? 'admin' : 'user',
          joinedAt: new Date(),
          status: 'active',
          stats: { streamsCount: 0, downloadsCount: 0 }
        };
        await db.collection('users').doc(mockUid).set(matchedUser);
      } else if (email === 'jupiterbania472@gmail.com' && matchedUser.role !== 'admin') {
        matchedUser.role = 'admin';
        await db.collection('users').doc(matchedUser.uid).update({ role: 'admin' });
      }

      if (matchedUser.status === 'banned') {
        return res.status(403).json({ status: 'error', message: 'Your account has been banned by the administrator.' });
      }

      // Generate mock jwt token (base64 string)
      const payload = {
        uid: matchedUser.uid,
        email: matchedUser.email,
        name: matchedUser.username,
        role: matchedUser.role,
        status: matchedUser.status
      };
      const token = Buffer.from(JSON.stringify(payload)).toString('base64');

      return res.json({
        status: 'success',
        message: 'Logged in successfully (Mock).',
        token,
        user: matchedUser
      });
    }

    // Live Firebase Sign-In via Firebase Auth REST API
    if (!FIREBASE_API_KEY) {
      return res.status(500).json({
        status: 'error',
        message: 'Firebase Web API Key is missing on the server. Contact administrator.'
      });
    }

    const signInUrl = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_API_KEY}`;
    const response = await axios.post(signInUrl, {
      email,
      password,
      returnSecureToken: true
    });

    const { idToken, localId } = response.data;

    // Fetch user profile from database
    const userDoc = await db.collection('users').doc(localId).get();
    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User profile not found.' });
    }

    const profile = userDoc.data();
    if (profile.email === 'jupiterbania472@gmail.com' && profile.role !== 'admin') {
      profile.role = 'admin';
      await db.collection('users').doc(localId).update({ role: 'admin' });
    }

    if (profile.status === 'banned') {
      return res.status(403).json({ status: 'error', message: 'Your account has been banned.' });
    }

    res.json({
      status: 'success',
      token: idToken,
      user: profile
    });
  } catch (error) {
    console.error('[Auth API] Login error:', error.message);
    const errorMsg = error.response?.data?.error?.message || error.message;
    let userMsg = 'Invalid email or password.';
    if (errorMsg === 'EMAIL_NOT_FOUND' || errorMsg === 'INVALID_PASSWORD') {
      userMsg = 'Invalid email or password.';
    } else if (errorMsg === 'USER_DISABLED') {
      userMsg = 'This account has been disabled.';
    }
    res.status(400).json({ status: 'error', message: userMsg, debug: errorMsg });
  }
});

// 3. POST /api/auth/google
// Verify Google Login ID Token
router.post('/google', async (req, res) => {
  const { idToken } = req.body;

  if (!idToken) {
    return res.status(400).json({ status: 'error', message: 'Google ID token is required.' });
  }

  try {
    let decodedToken;
    if (isMock) {
      decodedToken = {
        uid: `google-${Date.now()}`,
        email: 'googleuser@gmail.com',
        name: 'Google User',
        role: 'user'
      };
    } else {
      decodedToken = await auth.verifyIdToken(idToken);
    }

    const uid = decodedToken.uid;
    const email = decodedToken.email || '';
    const username = decodedToken.name || email.split('@')[0] || 'Google User';

    // Check if user profile already exists
    const userRef = db.collection('users').doc(uid);
    let userDoc = await userRef.get();

    let profile;
    if (!userDoc.exists) {
      profile = {
        uid,
        username,
        email,
        avatarUrl: decodedToken.picture || `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(username)}`,
        role: email === 'jupiterbania472@gmail.com' ? 'admin' : 'user',
        joinedAt: new Date(),
        status: 'active',
        stats: { streamsCount: 0, downloadsCount: 0 }
      };
      await userRef.set(profile);
      await incrementStat('totalUsers', 1);
    } else {
      profile = userDoc.data();
      if (profile.email === 'jupiterbania472@gmail.com' && profile.role !== 'admin') {
        profile.role = 'admin';
        await userRef.update({ role: 'admin' });
      }
    }

    if (profile.status === 'banned') {
      return res.status(403).json({ status: 'error', message: 'Your account has been banned.' });
    }

    // Return sign-in details
    res.json({
      status: 'success',
      token: isMock ? Buffer.from(JSON.stringify(profile)).toString('base64') : idToken,
      user: profile
    });
  } catch (error) {
    console.error('[Auth API] Google Sign-In error details:', error);
    const errorMsg = error.code === 'auth/argument-error' || error.code === 'auth/id-token-expired'
      ? 'Google session expired. Please sign in again.'
      : error.code === 'auth/invalid-id-token'
      ? 'Invalid Google token. Please try signing in again.'
      : 'Google authentication failed. Please try again.';
    res.status(400).json({ status: 'error', message: errorMsg, debug: error.message || String(error) });
  }
});

// 4. POST /api/auth/logout
router.post('/logout', checkAuth(false), (req, res) => {
  res.json({ status: 'success', message: 'Logged out successfully.' });
});

// 5. POST /api/auth/reset-password
// Requests reset password link
router.post('/reset-password', async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ status: 'error', message: 'Email address is required.' });
  }

  try {
    if (isMock) {
      return res.json({
        status: 'success',
        message: 'Password reset link sent to your email (Mock).'
      });
    }

    const link = await auth.generatePasswordResetLink(email);
    console.log(`[Auth API] Reset link for ${email}: ${link}`);
    
    // In production, we'd email this link using a service like SendGrid, Resend, or Firebase automatic SMTP.
    // For this build, we return success.
    res.json({
      status: 'success',
      message: 'Password reset email sent. Please check your inbox.'
    });
  } catch (error) {
    console.error('[Auth API] Reset password error:', error.message);
    res.status(400).json({ status: 'error', message: 'Failed to process password reset request.' });
  }
});

module.exports = router;
