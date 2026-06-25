const crypto = require('crypto');
const { db } = require('../config/firebase');

let cachedGlobalSettings = null;
let cachedSettingsTimestamp = 0;
const SETTINGS_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

// In-memory cache for user/guest limit checking to save Firestore reads
const limitsCache = new Map();
const LIMITS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes TTL

async function getGlobalSettings() {
  const now = Date.now();
  if (cachedGlobalSettings && (now - cachedSettingsTimestamp < SETTINGS_CACHE_TTL)) {
    return cachedGlobalSettings;
  }
  try {
    const settingsDoc = await db.collection('settings').doc('global').get();
    const globalSettings = settingsDoc.exists ? settingsDoc.data() : {
      guestVideoLimit: 5,
      userVideoLimit: 100,
      limitResetDays: 1,
      adsPercentage: 100,
      freeAccessActive: true
    };
    cachedGlobalSettings = globalSettings;
    cachedSettingsTimestamp = now;
    return globalSettings;
  } catch (error) {
    console.error('[Limits Utility] Error fetching settings, using fallback:', error.message);
    return cachedGlobalSettings || {
      guestVideoLimit: 5,
      userVideoLimit: 100,
      limitResetDays: 1,
      adsPercentage: 100,
      freeAccessActive: true
    };
  }
}

function clearSettingsCache() {
  cachedGlobalSettings = null;
  cachedSettingsTimestamp = 0;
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

      // Fetch global settings (cached in-memory)
      const globalSettings = await getGlobalSettings();

      // If free access is not active, skip checks
      if (!globalSettings.freeAccessActive) {
        return { allowed: true };
      }

      const guestRef = db.collection('guest_limits').doc(ipHash);
      const now = new Date();
      const nowTime = now.getTime();
      const cacheKey = `guest_${ipHash}`;
      const cached = limitsCache.get(cacheKey);

      let limitUsage = { count: 0, lastReset: now.toISOString(), watchedVideoIds: [] };

      if (cached && (nowTime - cached.timestamp < LIMITS_CACHE_TTL)) {
        limitUsage = cached.limitUsage;
      } else {
        const guestSnap = await guestRef.get();
        if (guestSnap.exists) {
          const guestData = guestSnap.data();
          limitUsage = guestData.limitUsage || limitUsage;
          if (!limitUsage.watchedVideoIds) {
            limitUsage.watchedVideoIds = [];
          }
        }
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

      // Save/update cache
      limitsCache.set(cacheKey, { limitUsage, timestamp: nowTime });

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
    // Fetch global settings (cached in-memory)
    const globalSettings = await getGlobalSettings();

    if (!globalSettings.freeAccessActive) {
      return { allowed: true };
    }

    const userRef = db.collection('users').doc(user.uid);
    const now = new Date();
    const nowTime = now.getTime();
    const cacheKey = `user_${user.uid}`;
    const cached = limitsCache.get(cacheKey);

    let limitUsage;

    if (cached && (nowTime - cached.timestamp < LIMITS_CACHE_TTL)) {
      limitUsage = cached.limitUsage;
    } else {
      const userSnap = await userRef.get();
      if (!userSnap.exists) {
        return { allowed: true };
      }
      const userData = userSnap.data();
      limitUsage = userData.limitUsage || { count: 0, lastReset: now.toISOString(), watchedVideoIds: [] };
      if (!limitUsage.watchedVideoIds) {
        limitUsage.watchedVideoIds = [];
      }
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

    // Save/update cache
    limitsCache.set(cacheKey, { limitUsage, timestamp: nowTime });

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
        await db.collection('guest_limits').doc(ipHash).set({ limitUsage }, { merge: true });
        
        // Update cache immediately to prevent stale check
        limitsCache.set(`guest_${ipHash}`, { limitUsage, timestamp: Date.now() });
        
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
      await db.collection('users').doc(user.uid).update({ limitUsage });
      
      // Update cache immediately to prevent stale check
      limitsCache.set(`user_${user.uid}`, { limitUsage, timestamp: Date.now() });
    }
  } catch (error) {
    console.error('[Limits Utility] incrementLimit error:', error.message);
  }
}

module.exports = {
  checkLimit,
  incrementLimit,
  clearSettingsCache
};
