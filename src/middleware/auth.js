const { auth, db } = require('../config/firebase');
const { incrementStat } = require('../utils/stats');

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

// In-memory cache for user profiles to save Firestore reads on active user sessions
const userCache = new Map();
const USER_CACHE_TTL = 2 * 60 * 1000; // 2 minutes TTL

/**
 * Clear a cached user profile by UID
 */
function clearUserCache(uid) {
  if (uid) {
    userCache.delete(uid);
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

      const now = Date.now();
      const cached = userCache.get(uid);
      let userProfile = null;

      if (cached && (now - cached.timestamp < USER_CACHE_TTL)) {
        userProfile = cached.profile;
      } else {
        // Retrieve additional profile data from database (role, status)
        const userDoc = await db.collection('users').doc(uid).get();
        
        if (userDoc.exists) {
          userProfile = userDoc.data();
        } else {
          // First-time registration or login sync fallback
          userProfile = {
            uid: uid,
            email: decodedToken.email || '',
            username: decodedToken.name || decodedToken.email?.split('@')[0] || 'TeraStream User',
            role: decodedToken.role || 'user',
            status: 'active',
            joinedAt: new Date()
          };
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
              if (userDoc.exists) {
                await db.collection('users').doc(uid).update({
                  role: 'user',
                  'premiumPlan.status': 'expired'
                });
                console.log(`[Auth Middleware] Premium expired for user ${uid}. Downgraded to user role.`);
              }
            }
          }
        }

        if (!userDoc.exists) {
          // Auto-save user record if not present
          await db.collection('users').doc(uid).set(userProfile);
          await incrementStat('totalUsers', 1);
        } else if (userDoc.data().role !== userProfile.role) {
          // Sync role to database if it changed (e.g. from user to admin)
          await db.collection('users').doc(uid).update({ role: userProfile.role });
        }

        // Save to in-memory cache
        userCache.set(uid, { profile: userProfile, timestamp: now });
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

module.exports = {
  checkAuth,
  restrictTo,
  clearUserCache
};
