const { db } = require('../config/firebase');

/**
 * Checks if a user has exceeded their video limits.
 * @param {Object} user - The authenticated user object (from checkAuth).
 * @param {string} videoId - The ID of the video being accessed.
 * @returns {Promise<Object>} An object containing allowed: boolean, message?: string, limitUsage?: Object, globalSettings?: Object
 */
async function checkLimit(user, videoId) {
  if (!user || user.uid === 'guest') {
    // Guest limits are enforced client-side via localStorage, so allow here
    return { allowed: true };
  }

  // Admins and Premium users are exempt from limits
  if (user.role === 'admin' || user.role === 'premium') {
    return { allowed: true };
  }

  try {
    // Fetch global settings
    const settingsDoc = await db.collection('settings').doc('global').get();
    const globalSettings = settingsDoc.exists ? settingsDoc.data() : {
      guestVideoLimit: 5,
      userVideoLimit: 100,
      limitResetDays: 1,
      adsPercentage: 100,
      freeAccessActive: true
    };

    // If free access is not active under limits, restrict or allow normally (default to allow since it's just checking limits)
    if (!globalSettings.freeAccessActive) {
      return { allowed: true };
    }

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
    if (limitUsage.count >= (globalSettings.userVideoLimit || 100)) {
      return {
        allowed: false,
        message: `You have reached your limit of ${globalSettings.userVideoLimit} free videos for this period. Please upgrade to Premium or wait for the limit to reset.`
      };
    }

    return { allowed: true, limitUsage, globalSettings };
  } catch (error) {
    console.error('[Limits Utility] checkLimit error:', error.message);
    // Allow access on DB errors to avoid locking out users
    return { allowed: true };
  }
}

/**
 * Increments the video limit usage count for a user.
 * @param {Object} user - The authenticated user object.
 * @param {string} videoId - The ID of the video being tracked.
 */
async function incrementLimit(user, videoId) {
  if (!user || user.uid === 'guest' || user.role === 'admin' || user.role === 'premium') {
    return;
  }

  try {
    const { allowed, limitUsage } = await checkLimit(user, videoId);
    if (!allowed || !limitUsage) return;

    if (!limitUsage.watchedVideoIds.includes(videoId)) {
      limitUsage.count += 1;
      limitUsage.watchedVideoIds.push(videoId);
      await db.collection('users').doc(user.uid).update({ limitUsage });
    }
  } catch (error) {
    console.error('[Limits Utility] incrementLimit error:', error.message);
  }
}

module.exports = {
  checkLimit,
  incrementLimit
};
