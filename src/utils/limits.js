const crypto = require('crypto');
const { db } = require('../config/firebase');

/**
 * MD5 hash the client IP to protect privacy while maintaining uniqueness.
 */
function getHashedIp(clientIp) {
  const ip = clientIp || 'unknown_ip';
  return crypto.createHash('md5').update(ip).digest('hex');
}

/**
 * Checks if a user has exceeded their video limits.
 * Handles both registered users (by UID) and guests (by hashed IP).
 * 
 * @param {Object} user - The authenticated user object (from checkAuth).
 * @param {string} videoId - The ID of the video being accessed.
 * @param {string} clientIp - The IP address of the client request.
 * @returns {Promise<Object>} An object containing allowed: boolean, message?: string, limitUsage?: Object, globalSettings?: Object
 */
async function checkLimit(user, videoId, clientIp) {
  // Fetch global settings
  let globalSettings = {
    guestVideoLimit: 5,
    userVideoLimit: 100,
    limitResetDays: 1,
    adsPercentage: 100,
    freeAccessActive: true
  };
  
  try {
    const settingsDoc = await db.collection('settings').doc('global').get();
    if (settingsDoc.exists) {
      globalSettings = { ...globalSettings, ...settingsDoc.data() };
    }
  } catch (error) {
    console.error('[Limits Utility] Error fetching global settings:', error.message);
  }

  // If free access is not active under limits, restrict or allow normally (default to allow)
  if (!globalSettings.freeAccessActive) {
    return { allowed: true };
  }

  // Admins and Premium users are exempt from limits
  if (user && (user.role === 'admin' || user.role === 'premium')) {
    return { allowed: true };
  }

  const isGuest = !user || user.uid === 'guest';

  if (isGuest) {
    try {
      const hashedIp = getHashedIp(clientIp);
      const guestRef = db.collection('guest_limits').doc(hashedIp);
      const guestSnap = await guestRef.get();
      
      const now = new Date();
      let limitUsage = { count: 0, lastReset: now.toISOString(), watchedVideoIds: [] };

      if (guestSnap.exists) {
        const data = guestSnap.data();
        limitUsage = data.limitUsage || limitUsage;
      }

      // Check reset duration
      const lastResetDate = new Date(limitUsage.lastReset);
      const diffTime = Math.abs(now - lastResetDate);
      const diffDays = diffTime / (1000 * 60 * 60 * 24);

      if (diffDays >= (globalSettings.limitResetDays || 1)) {
        limitUsage = {
          count: 0,
          lastReset: now.toISOString(),
          watchedVideoIds: []
        };
      }

      if (!limitUsage.watchedVideoIds) {
        limitUsage.watchedVideoIds = [];
      }

      // If already watched this video in this reset period, permit access
      if (limitUsage.watchedVideoIds.includes(videoId)) {
        return { allowed: true, limitUsage, globalSettings };
      }

      // Check if limit exceeded
      const limit = globalSettings.guestVideoLimit || 5;
      if (limitUsage.count >= limit) {
        return {
          allowed: false,
          message: `You have reached your limit of ${limit} free videos for this period. Please create an account or upgrade to Premium to continue.`
        };
      }

      return { allowed: true, limitUsage, globalSettings };
    } catch (error) {
      console.error('[Limits Utility] checkLimit guest error:', error.message);
      return { allowed: true };
    }
  } else {
    try {
      const userRef = db.collection('users').doc(user.uid);
      const userSnap = await userRef.get();
      if (!userSnap.exists) {
        return { allowed: true };
      }
      const userData = userSnap.data();

      const now = new Date();
      let limitUsage = userData.limitUsage || { count: 0, lastReset: now.toISOString(), watchedVideoIds: [] };

      // Check reset duration
      const lastResetDate = new Date(limitUsage.lastReset);
      const diffTime = Math.abs(now - lastResetDate);
      const diffDays = diffTime / (1000 * 60 * 60 * 24);

      if (diffDays >= (globalSettings.limitResetDays || 1)) {
        limitUsage = {
          count: 0,
          lastReset: now.toISOString(),
          watchedVideoIds: []
        };
      }

      if (!limitUsage.watchedVideoIds) {
        limitUsage.watchedVideoIds = [];
      }

      // If already watched this video in this reset period, permit access
      if (limitUsage.watchedVideoIds.includes(videoId)) {
        return { allowed: true, limitUsage, globalSettings };
      }

      // Check if limit exceeded
      const limit = globalSettings.userVideoLimit || 100;
      if (limitUsage.count >= limit) {
        return {
          allowed: false,
          message: `You have reached your limit of ${limit} free videos for this period. Please upgrade to Premium or wait for the limit to reset.`
        };
      }

      return { allowed: true, limitUsage, globalSettings };
    } catch (error) {
      console.error('[Limits Utility] checkLimit user error:', error.message);
      return { allowed: true };
    }
  }
}

/**
 * Increments the video limit usage count for a user or guest.
 * 
 * @param {Object} user - The authenticated user object.
 * @param {string} videoId - The ID of the video being tracked.
 * @param {string} clientIp - The IP address of the client request.
 */
async function incrementLimit(user, videoId, clientIp) {
  if (user && (user.role === 'admin' || user.role === 'premium')) {
    return;
  }

  const isGuest = !user || user.uid === 'guest';

  try {
    const { allowed, limitUsage } = await checkLimit(user, videoId, clientIp);
    if (!allowed || !limitUsage) return;

    if (!limitUsage.watchedVideoIds.includes(videoId)) {
      limitUsage.count += 1;
      limitUsage.watchedVideoIds.push(videoId);

      if (isGuest) {
        const hashedIp = getHashedIp(clientIp);
        await db.collection('guest_limits').doc(hashedIp).set({
          limitUsage,
          updatedAt: new Date()
        }, { merge: true });
        console.log(`[Limits Utility] Incremented guest limit for hashed IP ${hashedIp}: count=${limitUsage.count}`);
      } else {
        await db.collection('users').doc(user.uid).update({ limitUsage });
        console.log(`[Limits Utility] Incremented user limit for UID ${user.uid}: count=${limitUsage.count}`);
      }
    }
  } catch (error) {
    console.error('[Limits Utility] incrementLimit error:', error.message);
  }
}

module.exports = {
  checkLimit,
  incrementLimit
};
