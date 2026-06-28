const crypto = require('crypto');
const { db } = require('../config/firebase');

// In-memory cache for global settings to prevent database reads on every limit check
let cachedGlobalSettings = null;
let cachedGlobalSettingsTs = 0;
const SETTINGS_CACHE_TTL = 15 * 60 * 1000; // 15 minutes

// In-memory cache for guest IP limit checks (5 minutes TTL)
const guestLimitCache = new Map();
const GUEST_CACHE_TTL = 5 * 60 * 1000;

async function getGlobalSettings() {
  const now = Date.now();
  if (cachedGlobalSettings && (now - cachedGlobalSettingsTs < SETTINGS_CACHE_TTL)) {
    return cachedGlobalSettings;
  }
  try {
    const settingsDoc = await db.collection('settings').doc('global').get();
    cachedGlobalSettings = settingsDoc.exists ? settingsDoc.data() : {
      guestVideoLimit: 5,
      userVideoLimit: 100,
      limitResetDays: 1,
      adsPercentage: 0,
      freeAccessActive: true,
      adsLink: 'https://www.effectivecpmnetwork.com/x4kr5y2q5?key=4798267cd8dced9553dc4fe01d46a87f',
      watchCountToEarn: 3,
      coinsRewardAmount: 5
    };
    cachedGlobalSettingsTs = now;
  } catch (err) {
    console.error('[Limits Utility] Failed to fetch settings:', err.message);
    if (cachedGlobalSettings) return cachedGlobalSettings;
    return {
      guestVideoLimit: 5,
      userVideoLimit: 100,
      limitResetDays: 1,
      adsPercentage: 0,
      freeAccessActive: true,
      adsLink: 'https://www.effectivecpmnetwork.com/x4kr5y2q5?key=4798267cd8dced9553dc4fe01d46a87f',
      watchCountToEarn: 3,
      coinsRewardAmount: 5
    };
  }
  return cachedGlobalSettings;
}

function clearSettingsCache() {
  cachedGlobalSettings = null;
  cachedGlobalSettingsTs = 0;
  guestLimitCache.clear();
  console.log('[Limits] Global settings and guest cache cleared.');
}

/**
 * Checks if a user or guest has exceeded their video limits.
 * @param {Object} user - The authenticated user object (from checkAuth).
 * @param {string} videoId - The ID of the video being accessed.
 * @param {string} [ipAddress] - Client's IP address (for guest tracking).
 * @returns {Promise<Object>} An object containing allowed: boolean, message?: string, limitUsage?: Object, globalSettings?: Object
 */
async function checkLimit(user, videoId, ipAddress = null) {
  // ─── Guest Limit Checking ──────────────────────────────────────────────────
  if (!user || user.uid === 'guest') {
    if (!ipAddress) {
      // Safe fallback if client IP is not provided
      return { allowed: true };
    }

    try {
      const ipHash = crypto.createHash('md5').update(ipAddress).digest('hex');

      // Fetch global settings from cache/db
      const globalSettings = await getGlobalSettings();

      // If free access is not active, skip checks
      if (!globalSettings.freeAccessActive) {
        return { allowed: true };
      }

      const now = new Date();
      let limitUsage = { count: 0, lastReset: now.toISOString(), watchedVideoIds: [] };

      const cachedGuest = guestLimitCache.get(ipHash);
      if (cachedGuest && (Date.now() - cachedGuest.ts < GUEST_CACHE_TTL)) {
        limitUsage = cachedGuest.limitUsage;
      } else {
        const guestRef = db.collection('guest_limits').doc(ipHash);
        const guestSnap = await guestRef.get();

        if (guestSnap.exists) {
          const guestData = guestSnap.data();
          limitUsage = guestData.limitUsage || limitUsage;
        }
        guestLimitCache.set(ipHash, { limitUsage, ts: Date.now() });
      }

      if (!limitUsage.watchedVideoIds) {
        limitUsage.watchedVideoIds = [];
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
        guestLimitCache.set(ipHash, { limitUsage, ts: Date.now() });
      }

      // If already watched this video in this reset period, permit access
      if (limitUsage.watchedVideoIds.includes(videoId)) {
        return { allowed: true, limitUsage, globalSettings };
      }

      // Check if limit exceeded
      if (limitUsage.count >= (globalSettings.guestVideoLimit || 5)) {
        return {
          allowed: false,
          message: `Guests are limited to ${globalSettings.guestVideoLimit || 5} free videos per day. Please register a free account to continue watching.`
        };
      }

      return { allowed: true, limitUsage, globalSettings };
    } catch (error) {
      console.error('[Limits Utility] Guest checkLimit error:', error.message);
      return { allowed: true };
    }
  }

  // ─── Registered User Limit Checking ───────────────────────────────────────
  // Admins and Premium users are exempt from limits
  if (user.role === 'admin' || user.role === 'premium') {
    return { allowed: true };
  }

  try {
    // Fetch global settings from cache/db
    const globalSettings = await getGlobalSettings();

    if (!globalSettings.freeAccessActive) {
      return { allowed: true };
    }

    // ⭐ OPTIMIZATION: Bypassed redundant Firestore read. Since `user` is pre-loaded by checkAuth 
    // and contains the database document fields, we use it directly as userData.
    const userData = user;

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

    // Assign the limitUsage object back to user profile so it's retained in memory
    userData.limitUsage = limitUsage;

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
    return { allowed: true };
  }
}

/**
 * Increments the video limit usage count for a user or guest.
 * @param {Object} user - The authenticated user object.
 * @param {string} videoId - The ID of the video being tracked.
 * @param {string} [ipAddress] - Client's IP address (for guest tracking).
 */
async function incrementLimit(user, videoId, ipAddress = null) {
  if (user && (user.role === 'admin' || user.role === 'premium')) {
    return;
  }

  // Guest increment
  if (!user || user.uid === 'guest') {
    if (!ipAddress) return;
    try {
      const { allowed, limitUsage } = await checkLimit(user, videoId, ipAddress);
      if (!allowed || !limitUsage) return;

      const ipHash = crypto.createHash('md5').update(ipAddress).digest('hex');

      if (!limitUsage.watchedVideoIds.includes(videoId)) {
        limitUsage.count += 1;
        limitUsage.watchedVideoIds.push(videoId);
        guestLimitCache.set(ipHash, { limitUsage, ts: Date.now() });
        await db.collection('guest_limits').doc(ipHash).set({ limitUsage }, { merge: true });
        console.log(`[Limits] Incremented guest limit for IP hash ${ipHash} to ${limitUsage.count}`);
      }
    } catch (error) {
      console.error('[Limits Utility] incrementLimit error for guest:', error.message);
    }
    return;
  }

  // User increment
  try {
    const { allowed, limitUsage } = await checkLimit(user, videoId);
    if (!allowed || !limitUsage) return;

    if (!limitUsage.watchedVideoIds.includes(videoId)) {
      limitUsage.count += 1;
      limitUsage.watchedVideoIds.push(videoId);
      
      // Ensure local request user object is updated
      user.limitUsage = limitUsage;

      await db.collection('users').doc(user.uid).update({ limitUsage });

      // ⭐ Sync in-memory user cache with the updated limitUsage to prevent race conditions
      try {
        const { updateUserCacheLimit } = require('../middleware/auth');
        updateUserCacheLimit(user.uid, limitUsage);
      } catch (cacheErr) {
        console.error('[Limits Utility] failed to update user cache:', cacheErr.message);
      }
    }
  } catch (error) {
    console.error('[Limits Utility] incrementLimit error:', error.message);
  }
}

module.exports = {
  checkLimit,
  incrementLimit,
  clearSettingsCache,
  getGlobalSettings
};
