const { auth, db } = require('../config/firebase');

/**
 * Robustly parse any Firestore Timestamp / serialised Timestamp / JS Date / ISO string into a JS Date.
 * Returns null if the value cannot be parsed or is clearly invalid.
 */
const parseExpiryDate = (exp) => {
  if (!exp) return null;
  // Firestore Timestamp object with toDate() method
  if (typeof exp.toDate === 'function') return exp.toDate();
  // Serialised Firestore Timestamp { seconds, nanoseconds } or { _seconds, _nanoseconds }
  if (typeof exp.seconds === 'number') return new Date(exp.seconds * 1000);
  if (typeof exp._seconds === 'number') return new Date(exp._seconds * 1000);
  // ISO string or numeric timestamp
  const d = new Date(exp);
  return isNaN(d.getTime()) ? null : d;
};

/**
 * Middleware to verify Firebase ID tokens.
 * Supports public/optional auth (bypasses for guest users instead of throwing 401).
 * @param {boolean} required - If true, throws 401 if token is missing.
 */
const userCache = new Map();
const USER_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes cache

function clearUserCache(uid) {
  if (uid) {
    userCache.delete(uid);
    console.log(`[Auth Cache] Cleared cache for user: ${uid}`);
  }
}

/**
 * Middleware to verify Firebase ID tokens.
 * Supports public/optional auth (bypasses for guest users instead of throwing 401).
 * @param {boolean} required - If true, throws 401 if token is missing.
 */
function checkAuth(required = true) {
  return async (req, res, next) => {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      if (required) {
        return res.status(401).json({ status: 'error', message: 'Unauthorized. Access token is missing or invalid.' });
      }
      // Attach guest context
      req.user = {
        uid: 'guest',
        email: 'guest@terastream.com',
        role: 'guest',
        username: 'Guest User',
        status: 'active'
      };
      return next();
    }

    const token = authHeader.split('Bearer ')[1];

    try {
      // Verify token
      const decodedToken = await auth.verifyIdToken(token);
      const uid = decodedToken.uid;

      // Check cache first
      const cached = userCache.get(uid);
      let userProfile = null;
      let isNewUser = false;
      let roleMismatch = false;

      if (cached && (Date.now() - cached.timestamp < USER_CACHE_TTL_MS)) {
        userProfile = { ...cached.data };
      } else {
        const userDoc = await db.collection('users').doc(uid).get();
        if (userDoc.exists) {
          userProfile = userDoc.data();
          if (userDoc.data().role !== decodedToken.role && decodedToken.role) {
            roleMismatch = true;
          }
        } else {
          isNewUser = true;
          userProfile = {
            uid: uid,
            email: decodedToken.email || '',
            username: decodedToken.name || decodedToken.email?.split('@')[0] || 'TeraStream User',
            role: decodedToken.role || 'user',
            status: 'active',
            joinedAt: new Date()
          };
        }

        // Cache the profile
        userCache.set(uid, {
          data: { ...userProfile },
          timestamp: Date.now()
        });
      }

      // Automatically override role to 'admin' for the master email
      if (userProfile.email === 'jupiterbania472@gmail.com') {
        userProfile.role = 'admin';
      }

      // Automatically check and handle premium plan expiration
      if (userProfile.role === 'premium' && userProfile.premiumPlan) {
        const { expiresAt: rawExpiry } = userProfile.premiumPlan;

        if (rawExpiry) {
          // Parse the expiry using the robust helper
          const expiresAt = parseExpiryDate(rawExpiry);

          if (expiresAt === null) {
            // Could not parse — treat as LIFETIME (do not expire)
            console.warn(`[Auth Middleware] Could not parse premiumPlan.expiresAt for user ${uid}. Treating as active.`);
          } else if (expiresAt < new Date()) {
            // Expiry date is valid and is in the past — downgrade
            userProfile.role = 'user';
            userProfile.premiumPlan.status = 'expired';
            await db.collection('users').doc(uid).update({
              role: 'user',
              'premiumPlan.status': 'expired'
            });
            console.log(`[Auth Middleware] Premium expired for user ${uid}. Downgraded to user role.`);
            userCache.set(uid, {
              data: { ...userProfile },
              timestamp: Date.now()
            });
          }
          // else: expiry is in the future — keep as premium (no action)
        }
        // else: no expiresAt means LIFETIME premium — keep as premium
      }

      // Automatically check and handle daily video limit reset
      if (userProfile.role === 'user' && userProfile.limitUsage) {
        const now = new Date();
        const lastResetDate = new Date(userProfile.limitUsage.lastReset || now);
        const diffTime = Math.abs(now - lastResetDate);
        const diffDays = diffTime / (1000 * 60 * 60 * 24);

        // Fetch settings (using lazy import to avoid circular dependency)
        let limitResetDays = 1;
        try {
          const { getGlobalSettings } = require('../utils/limits');
          const globalSettings = await getGlobalSettings();
          limitResetDays = globalSettings.limitResetDays || 1;
        } catch (settingsErr) {
          console.warn('[Auth Middleware] Failed to fetch settings for limit check:', settingsErr.message);
        }

        if (diffDays >= limitResetDays) {
          userProfile.limitUsage = {
            count: 0,
            lastReset: now.toISOString(),
            watchedVideoIds: []
          };
          // Non-blocking update to database
          db.collection('users').doc(uid).update({ limitUsage: userProfile.limitUsage })
            .catch(err => console.error('[Auth Middleware] Failed to reset user limit in DB:', err.message));

          // Also update the cached object in userCache
          const cachedEntry = userCache.get(uid);
          if (cachedEntry) {
            cachedEntry.data.limitUsage = userProfile.limitUsage;
          }
        }
      }

      if (isNewUser) {
        // Auto-save user record if not present
        await db.collection('users').doc(uid).set(userProfile);
      } else if (roleMismatch) {
        // Sync role to database if it changed (e.g. from user to admin)
        await db.collection('users').doc(uid).update({ role: userProfile.role });
      }

      // Check if user is banned
      if (userProfile.status === 'banned') {
        return res.status(403).json({ status: 'error', message: 'Access denied. This user account has been banned by the administrator.' });
      }

      req.user = userProfile;
      next();
    } catch (error) {
      console.error('[Auth Middleware] Verification failed:', error.message);
      return res.status(401).json({ status: 'error', message: 'Unauthorized. Access token is expired or invalid.' });
    }
  };
}

/**
 * Middleware to enforce role requirements.
 * @param {string[]} allowedRoles - Array of roles allowed to access the route.
 */
function restrictTo(allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ status: 'error', message: 'Forbidden. You do not have permission to perform this action.' });
    }
    next();
  };
}

/**
 * Sync in-memory user cache limitUsage.
 */
function updateUserCacheLimit(uid, limitUsage) {
  const cached = userCache.get(uid);
  if (cached && cached.data) {
    cached.data.limitUsage = limitUsage;
  }
}

/**
 * Directly update or insert partial user profile data into in-memory user cache.
 */
function updateUserCache(uid, partialData) {
  if (!uid) return;
  const cached = userCache.get(uid);
  if (cached && cached.data) {
    cached.data = { ...cached.data, ...partialData };
    cached.timestamp = Date.now();
  } else {
    userCache.set(uid, {
      data: { ...partialData, uid },
      timestamp: Date.now()
    });
  }
}

module.exports = {
  checkAuth,
  restrictTo,
  clearUserCache,
  updateUserCacheLimit,
  updateUserCache
};

