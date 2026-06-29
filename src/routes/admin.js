const express = require('express');
const router = express.Router();
const os = require('os');
const crypto = require('crypto');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }); // 5MB limit
const { uploadToR2, getR2PublicUrl } = require('../utils/r2');
const { db, isMock } = require('../config/firebase');
const { checkAuth, restrictTo } = require('../middleware/auth');
const { autoLoginTeraBox } = require('../utils/autologin');

// ─── Runtime NDUS Cookie Store ───────────────────────────────────────────────
// ─── Runtime NDUS Cookie Store with 60s Cache ───────────────────────────────
let cachedActiveCookies = null;
let cacheExpiry = 0;

function clearCookieCache() {
  cachedActiveCookies = null;
  cacheExpiry = 0;
  console.log('[Cookies] Local memory active cookies cache cleared.');
}

// Fetch active cookies from Firestore with caching
async function getActiveCookies() {
  const now = Date.now();
  if (cachedActiveCookies && now < cacheExpiry) {
    return cachedActiveCookies;
  }
  try {
    const snapshot = await db.collection('cookies').where('status', '==', 'active').get();
    const list = [];
    snapshot.forEach(doc => {
      const data = doc.data();
      list.push({ 
        id: doc.id, 
        ...data,
        serverName: data.serverName || data.name || 'Server 01'
      });
    });
    cachedActiveCookies = list;
    cacheExpiry = now + 24 * 60 * 60 * 1000; // Cache for 24 hours (cleared instantly on cookie mutation)
    return list;
  } catch (err) {
    console.error('[Admin] Error fetching cookies from Firestore:', err.message);
    return cachedActiveCookies || []; // Fallback to cache on error
  }
}

function isPremiumCookie(c) {
  if (!c) return false;
  if (c.isPremium === true || c.premium === true) return true;
  const tierVal = String(c.tier || c.cookieType || c.type || c.cookie_type || '').trim().toLowerCase();
  if (tierVal === 'premium') return true;
  const nameVal = String(c.name || c.serverName || '').trim().toLowerCase();
  return nameVal.includes('premium');
}

/**
 * Get active cookies filtered by tier.
 * Cookies without a 'tier' field default to 'normal' (backward compatible).
 * @param {'premium'|'normal'} tier
 */
async function getCookiesByTier(tier) {
  const all = await getActiveCookies();
  return all.filter(c => {
    if (c.status !== 'active') return false;
    const isPrem = isPremiumCookie(c);
    return tier === 'premium' ? isPrem : !isPrem;
  });
}

/**
 * Pick a random cookie from a pool, weighted by fewer failures = higher chance.
 */
function pickFromPool(pool) {
  if (pool.length === 0) return null;
  // Simple random — can be upgraded to weighted later
  return pool[Math.floor(Math.random() * pool.length)];
}

/**
 * Select the best cookie for a given user based on their plan/tier.
 * Premium users → premium cookies first → normal fallback
 * Normal users  → normal cookies first  → premium fallback
 *
 * Returns: { value: string, tier: string, cookieId: string }
 */
async function selectCookieForUser(user) {
  // Always prioritize premium cookies first, falling back to normal cookies only when premium is empty.
  const primaryTier   = 'premium';
  const fallbackTier  = 'normal';

  // 1st choice: primary tier
  const primaryPool = await getCookiesByTier(primaryTier);
  const primaryPick = pickFromPool(primaryPool);
  if (primaryPick) {
    console.log(`[Cookies] Selected ${primaryTier} cookie "${primaryPick.name || primaryPick.id}"`);
    return { value: primaryPick.value, tier: primaryTier, cookieId: primaryPick.id };
  }

  // 2nd choice: fallback tier (other pool)
  const fallbackPool = await getCookiesByTier(fallbackTier);
  const fallbackPick = pickFromPool(fallbackPool);
  if (fallbackPick) {
    console.log(`[Cookies] Primary tier (${primaryTier}) empty. Falling back to ${fallbackTier} cookie "${fallbackPick.name || fallbackPick.id}"`);
    return { value: fallbackPick.value, tier: fallbackTier, cookieId: fallbackPick.id };
  }

  // Last resort: any active cookie regardless of tier
  const all = await getActiveCookies();
  const anyActive = all.filter(c => c.status === 'active');
  const anyPick = pickFromPool(anyActive);
  if (anyPick) {
    console.log(`[Cookies] All tiers empty. Using any active cookie "${anyPick.name || anyPick.id}"`);
    return { value: anyPick.value, tier: anyPick.tier || 'normal', cookieId: anyPick.id };
  }

  console.warn('[Cookies] No active cookies available at all!');
  return { value: '', tier: 'none', cookieId: null };
}

async function getSystemNdusCookie() {
  const cookies = await getActiveCookies();
  const active = cookies.filter(c => c.status === 'active');
  if (active.length > 0) {
    const idx = Math.floor(Math.random() * active.length);
    return active[idx].value;
  }
  return '';
}

async function selectActiveCookie(user, options = {}) {
  const { value } = await selectCookieForUser(user);
  return value;
}

// Secure all admin routes
router.use(checkAuth(true));
router.use(restrictTo(['admin']));

// ─── Admin Stats in-memory cache (5 min TTL) ─────────────────────────────────
let _adminStatsCache = null;
let _adminStatsCacheTs = 0;
const ADMIN_STATS_TTL_MS = 5 * 60 * 1000; // 5 minutes

// 1. GET /api/admin/stats
// Returns summary statistics for admin dashboard
router.get('/stats', async (req, res) => {
  try {
    // ⚡ OPTIMIZATION: Use 5-min in-memory cache + aggregated stats/global doc.
    // This replaces a full users-collection scan (N reads) with 1 doc read.
    const now = Date.now();
    if (_adminStatsCache && (now - _adminStatsCacheTs < ADMIN_STATS_TTL_MS)) {
      const serverStatus = {
        uptime: Math.floor(os.uptime()),
        ramUsage: `${(((os.totalmem() - os.freemem()) / os.totalmem()) * 100).toFixed(1)}%`,
        platform: os.platform(),
        dbConnected: true,
        dbMode: isMock ? 'Local JSON Mock DB' : 'Cloud Firestore'
      };
      return res.json({ status: 'success', data: { ..._adminStatsCache, serverStatus } });
    }

    // Try reading aggregated stats doc first (1 read instead of N)
    let totalUsers = 0;
    let totalStreams = 0;
    let totalDownloads = 0;
    let totalRevenue = 0;
    let usedAggregatedDoc = false;

    try {
      const statsDoc = await db.collection('stats').doc('global').get();
      if (statsDoc.exists) {
        const s = statsDoc.data();
        totalUsers = s.totalUsers || 0;
        totalStreams = s.totalStreams || 0;
        totalDownloads = s.totalDownloads || 0;
        totalRevenue = s.totalRevenue || 0;
        usedAggregatedDoc = true;
      }
    } catch (aggErr) {
      console.warn('[Admin Stats] Could not read stats/global doc, falling back:', aggErr.message);
    }

    // Fallback: full collection scan (only if aggregated doc missing — seeds it for future calls)
    if (!usedAggregatedDoc) {
      console.log('[Admin Stats] stats/global doc missing — seeding from collection scan (one-time only).');
      const usersSnapshot = await db.collection('users').get();
      totalUsers = usersSnapshot.size;
      usersSnapshot.forEach(doc => {
        const data = doc.data();
        if (data.stats) {
          totalStreams += data.stats.streamsCount || 0;
          totalDownloads += data.stats.downloadsCount || 0;
        }
        if (data.developerPlan && data.developerPlan.pricePaid) {
          totalRevenue += parseFloat(data.developerPlan.pricePaid) || 0;
        }
      });
      if (totalDownloads === 0) {
        try {
          const dlSnapshot = await db.collection('downloads').get();
          totalDownloads = dlSnapshot.size;
        } catch (_) {}
      }
      // Seed aggregated doc non-blocking for future requests
      db.collection('stats').doc('global').set(
        { totalUsers, totalStreams, totalDownloads, totalRevenue }, { merge: true }
      ).catch(e => console.warn('[Admin Stats] Failed to seed stats/global:', e.message));
    }

    const freeMem = os.freemem();
    const totalMem = os.totalmem();
    const serverStatus = {
      uptime: Math.floor(os.uptime()),
      ramUsage: `${(((totalMem - freeMem) / totalMem) * 100).toFixed(1)}%`,
      platform: os.platform(),
      dbConnected: true,
      dbMode: isMock ? 'Local JSON Mock DB' : 'Cloud Firestore'
    };

    const statsPayload = { totalUsers, totalStreams, totalDownloads, revenue: `$${totalRevenue.toFixed(2)}` };
    _adminStatsCache = statsPayload;
    _adminStatsCacheTs = now;

    res.json({ status: 'success', data: { ...statsPayload, serverStatus } });
  } catch (error) {
    console.error('[Admin API] Stats fetch error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 1b. GET /api/admin/user-analytics
// Real-time video watch analytics: Top viewers overall & Last 60 minutes breakdown
router.get('/user-analytics', async (req, res) => {
  try {
    // 1. Fetch Top Viewers Overall (from users collection)
    const topUsersSnapshot = await db.collection('users')
      .orderBy('stats.streamsCount', 'desc')
      .limit(15)
      .get();

    const topViewersOverall = [];
    topUsersSnapshot.forEach(doc => {
      const u = doc.data();
      topViewersOverall.push({
        uid: u.uid,
        email: u.email || 'No email',
        username: u.username || u.displayName || u.email?.split('@')[0] || 'User',
        role: u.role || 'user',
        totalStreams: u.stats?.streamsCount || 0,
        totalDownloads: u.stats?.downloadsCount || 0,
        joinedAt: u.joinedAt
      });
    });

    // 2. Fetch Recent Watch Activity (Last 60 Minutes)
    const sixtyMinsAgo = new Date(Date.now() - 60 * 60 * 1000);
    let recentHistorySnapshot;
    try {
      recentHistorySnapshot = await db.collection('history')
        .where('watchedAt', '>=', sixtyMinsAgo)
        .limit(300)
        .get();
    } catch (queryErr) {
      console.warn('[Admin Analytics] Index fallback for watchedAt history query:', queryErr.message);
      recentHistorySnapshot = await db.collection('history').limit(300).get();
    }

    const userRecentMap = {};
    let totalRecentStreams = 0;

    recentHistorySnapshot.forEach(doc => {
      const h = doc.data();
      if (!h.watchedAt) return;
      const watchTime = h.watchedAt.toDate ? h.watchedAt.toDate() : new Date(h.watchedAt);
      
      if (watchTime >= sixtyMinsAgo) {
        totalRecentStreams++;
        const uid = h.uid || 'guest';
        if (!userRecentMap[uid]) {
          userRecentMap[uid] = {
            uid,
            recentCount: 0,
            lastWatchedAt: watchTime,
            latestVideoId: h.videoId
          };
        }
        userRecentMap[uid].recentCount++;
        if (watchTime > userRecentMap[uid].lastWatchedAt) {
          userRecentMap[uid].lastWatchedAt = watchTime;
          userRecentMap[uid].latestVideoId = h.videoId;
        }
      }
    });

    const recentUids = Object.keys(userRecentMap).filter(id => id !== 'guest');
    const userDetailsMap = {};

    if (recentUids.length > 0) {
      for (let i = 0; i < recentUids.length; i += 10) {
        const batch = recentUids.slice(i, i + 10);
        try {
          const uSnap = await db.collection('users').where('uid', 'in', batch).get();
          uSnap.forEach(d => {
            const u = d.data();
            userDetailsMap[u.uid] = u;
          });
        } catch (_) {}
      }
    }

    const recentActiveUsers = Object.values(userRecentMap).map(item => {
      const u = userDetailsMap[item.uid] || {};
      return {
        ...item,
        email: u.email || (item.uid === 'guest' ? 'Guest User' : 'Unknown User'),
        username: u.username || u.displayName || u.email?.split('@')[0] || (item.uid === 'guest' ? 'Guest' : 'User'),
        role: u.role || (item.uid === 'guest' ? 'guest' : 'user'),
        totalStreams: u.stats?.streamsCount || item.recentCount
      };
    });

    recentActiveUsers.sort((a, b) => b.recentCount - a.recentCount);

    res.json({
      status: 'success',
      data: {
        summary: {
          totalRecentStreams,
          activeUsersLast60Mins: recentActiveUsers.length,
          topRecentUser: recentActiveUsers[0] ? recentActiveUsers[0].username : 'None'
        },
        topViewersOverall,
        recentActiveUsers
      }
    });
  } catch (error) {
    console.error('[Admin Analytics Error]:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 2. GET /api/admin/users
// Search and list users — paginated (limit 50) to avoid full collection scans
router.get('/users', async (req, res) => {
  const { query, lastKey } = req.query;

  try {
    let users = [];

    if (query && query.trim()) {
      // ⚡ OPTIMIZATION: When searching, use Firestore range query on email field.
      // This reads far fewer documents than fetching all users and filtering in-memory.
      const q = query.trim().toLowerCase();
      const emailSnapshot = await db.collection('users')
        .where('email', '>=', q)
        .where('email', '<=', q + '\uf8ff')
        .limit(50)
        .get();
      emailSnapshot.forEach(doc => users.push(doc.data()));

      // Also search by username prefix if no email results
      if (users.length === 0) {
        const nameSnapshot = await db.collection('users')
          .where('username', '>=', q)
          .where('username', '<=', q + '\uf8ff')
          .limit(50)
          .get();
        nameSnapshot.forEach(doc => users.push(doc.data()));
      }
    } else {
      // ⚡ OPTIMIZATION: Paginated fetch — 50 users per page using cursor.
      let queryRef = db.collection('users').orderBy('joinedAt', 'desc').limit(50);

      if (lastKey) {
        try {
          const lastDoc = await db.collection('users').doc(lastKey).get();
          if (lastDoc.exists) queryRef = queryRef.startAfter(lastDoc);
        } catch (_) {}
      }

      const snapshot = await queryRef.get();
      snapshot.forEach(doc => users.push(doc.data()));
    }

    // Provide nextLastKey for pagination cursor
    const nextLastKey = (!query && users.length === 50)
      ? (users[users.length - 1].uid || null)
      : null;

    res.json({ status: 'success', data: users, nextLastKey });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 3. PUT /api/admin/users/ban
// Ban or unban a user
router.put('/users/ban', async (req, res) => {
  const { uid, ban } = req.body;

  if (!uid) {
    return res.status(400).json({ status: 'error', message: 'uid is required.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User not found.' });
    }

    if (userDoc.data().role === 'admin') {
      return res.status(403).json({ status: 'error', message: 'Administrators cannot be banned.' });
    }

    const newStatus = ban ? 'banned' : 'active';
    await userRef.update({ status: newStatus });

    res.json({
      status: 'success',
      message: `User status updated to ${newStatus}.`
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 3.1 PUT /api/admin/users/role
// Update user's role (user, premium, admin)
router.put('/users/role', async (req, res) => {
  const { uid, role } = req.body;

  if (!uid || !role) {
    return res.status(400).json({ status: 'error', message: 'uid and role are required.' });
  }

  if (!['admin', 'user', 'premium'].includes(role)) {
    return res.status(400).json({ status: 'error', message: 'Invalid role provided. Role must be user, premium, or admin.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User not found.' });
    }

    const userData = userDoc.data();
    if (userData.role === 'admin' && req.user.uid !== uid) {
      return res.status(403).json({ status: 'error', message: 'Other administrators roles cannot be modified.' });
    }

    const updates = { role };
    if (role === 'premium') {
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 30);
      updates.premiumPlan = {
        planName: 'Admin Granted Premium',
        status: 'active',
        pricePaid: 0,
        expiresAt: expiresAt
      };
    } else if (role === 'user') {
      updates.premiumPlan = null;
    }

    await userRef.update(updates);

    res.json({
      status: 'success',
      message: `User role updated to ${role} successfully.`
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4. DELETE /api/admin/users/delete
// Delete user completely
router.delete('/users/delete', async (req, res) => {
  const { uid } = req.body;

  if (!uid) {
    return res.status(400).json({ status: 'error', message: 'uid is required.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User not found.' });
    }

    if (userDoc.data().role === 'admin') {
      return res.status(403).json({ status: 'error', message: 'Administrators cannot be deleted.' });
    }

    await userRef.delete();
    res.json({ status: 'success', message: 'User account deleted successfully.' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5. POST /api/admin/notifications
// Publish a new announcement notification
router.post('/notifications', upload.single('image'), async (req, res) => {
  const { title, message, type, targetRole, imageUrl } = req.body;

  if (!title || !message || !type || !targetRole) {
    return res.status(400).json({ status: 'error', message: 'All fields are required.' });
  }

  try {
    const notificationId = `nt_${Date.now()}`;
    let finalImageUrl = imageUrl || '';

    if (req.file) {
      const r2Key = `notifications/${notificationId}_${Date.now()}.jpg`;
      console.log(`[Admin Notification API] Uploading image to R2: ${r2Key}`);
      const success = await uploadToR2(r2Key, req.file.buffer, req.file.mimetype || 'image/jpeg');
      if (success) {
        finalImageUrl = getR2PublicUrl(r2Key);
        console.log(`[Admin Notification API] Image uploaded successfully. URL: ${finalImageUrl}`);
      } else {
        console.error('[Admin Notification API] R2 Upload failed, continuing without image.');
      }
    }

    const notification = {
      id: notificationId,
      title,
      message,
      type, // 'info' | 'alert' | 'news'
      targetRole, // 'all' | 'user' | 'admin'
      image: finalImageUrl,
      byAdmin: true,
      createdAt: new Date()
    };

    await db.collection('notifications').doc(notificationId).set(notification);

    res.status(201).json({
      status: 'success',
      message: 'Announcement broadcasted successfully.',
      data: notification
    });
  } catch (error) {
    console.error('[Admin Notification API] Broadcast error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5.1 GET /api/admin/notifications
// Fetch all announcements for admin dashboard listing
router.get('/notifications', async (req, res) => {
  try {
    const snapshot = await db.collection('notifications').where('byAdmin', '==', true).get();
    const list = [];
    snapshot.forEach(doc => {
      list.push(doc.data());
    });
    // Sort by createdAt descending
    list.sort((a, b) => {
      const tA = a.createdAt?._seconds || new Date(a.createdAt).getTime();
      const tB = b.createdAt?._seconds || new Date(b.createdAt).getTime();
      return tB - tA;
    });
    res.json({ status: 'success', data: list });
  } catch (error) {
    console.error('[Admin API] List notifications error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5.2 DELETE /api/admin/notifications/:id
// Delete an announcement
router.delete('/notifications/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await db.collection('notifications').doc(id).delete();
    res.json({ status: 'success', message: 'Announcement deleted successfully.' });
  } catch (error) {
    console.error('[Admin API] Delete notification error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5.3 PUT /api/admin/notifications/:id
// Edit an announcement (supports optional R2 image upload or URL)
router.put('/notifications/:id', upload.single('image'), async (req, res) => {
  const { id } = req.params;
  const { title, message, type, targetRole, imageUrl } = req.body;

  try {
    const docRef = db.collection('notifications').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Announcement not found.' });
    }

    const updates = { updatedAt: new Date() };
    if (title !== undefined) updates.title = title;
    if (message !== undefined) updates.message = message;
    if (type !== undefined) updates.type = type;
    if (targetRole !== undefined) updates.targetRole = targetRole;

    if (req.file) {
      const r2Key = `notifications/${id}_${Date.now()}.jpg`;
      console.log(`[Admin Notification API] Updating image on R2: ${r2Key}`);
      const success = await uploadToR2(r2Key, req.file.buffer, req.file.mimetype || 'image/jpeg');
      if (success) {
        updates.image = getR2PublicUrl(r2Key);
      }
    } else if (imageUrl !== undefined) {
      updates.image = imageUrl;
    }

    await docRef.update(updates);
    res.json({ status: 'success', message: 'Announcement updated successfully.', data: updates });
  } catch (error) {
    console.error('[Admin API] Update notification error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 6. POST /api/admin/video/featured
// Toggle featured status of a video
router.post('/video/featured', async (req, res) => {
  const { videoId, featured } = req.body;

  if (!videoId) return res.status(400).json({ status: 'error', message: 'videoId is required' });

  try {
    const videoRef = db.collection('videos').doc(videoId);
    const videoDoc = await videoRef.get();

    if (!videoDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video not found in system cache.' });
    }

    await videoRef.update({ isFeatured: !!featured });

    res.json({
      status: 'success',
      message: `Video featured tag updated to ${!!featured}.`
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 7. GET /api/admin/developers
// Lists all users with pending, active, or suspended developer accounts
router.get('/developers', async (req, res) => {
  try {
    const snapshot = await db.collection('users').get();
    const developers = [];

    snapshot.forEach(doc => {
      const data = doc.data();
      if (data.developerPlan) {
        developers.push({
          uid: data.uid,
          username: data.username,
          email: data.email,
          avatarUrl: data.avatarUrl,
          developerPlan: data.developerPlan,
          apiKey: data.apiKey || null
        });
      }
    });

    res.json({ status: 'success', data: developers });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 8. PUT /api/admin/developers/:uid
// Approves/Updates a developer's API Key and subscription limits
router.put('/developers/:uid', async (req, res) => {
  const { uid } = req.params;
  const { status, requestLimit, expiresAt, pricePaid, allowDownload } = req.body;

  if (!status) {
    return res.status(400).json({ status: 'error', message: 'status is required.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User not found.' });
    }

    const userData = userDoc.data();
    const currentPlan = userData.developerPlan || {};

    let apiKey = userData.apiKey || currentPlan.apiKey;
    
    // Generate secure live API Key if status is active and user does not have one yet
    if (status === 'active' && !apiKey) {
      apiKey = 'ts_live_' + crypto.randomBytes(20).toString('hex');
    }

    const updatedPlan = {
      status,
      apiKey: status === 'active' ? apiKey : (status === 'inactive' ? null : apiKey),
      requestLimit: parseInt(requestLimit) || currentPlan.requestLimit || 0,
      requestUsed: currentPlan.requestUsed || 0,
      pricePaid: parseFloat(pricePaid) || currentPlan.pricePaid || 0,
      expiresAt: expiresAt || currentPlan.expiresAt || null,
      requestedAt: currentPlan.requestedAt || null,
      allowDownload: allowDownload !== undefined ? allowDownload : (currentPlan.allowDownload !== false)
    };

    // Update root level apiKey for fast index querying, and plan details object
    await userRef.update({
      apiKey: status === 'active' ? apiKey : (status === 'inactive' ? null : apiKey),
      developerPlan: updatedPlan
    });

    res.json({
      status: 'success',
      message: 'Developer API subscription profile updated successfully.',
      data: updatedPlan
    });
  } catch (error) {
    console.error('[Admin API] Developer update error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 9. GET /api/admin/cookies
// List all cookies (active and expired)
router.get('/cookies', async (req, res) => {
  try {
    const snapshot = await db.collection('cookies').get();
    const list = [];
    snapshot.forEach(doc => {
      const data = doc.data();
      list.push({ 
        id: doc.id, 
        ...data, 
        serverName: data.serverName || data.name || 'Server 01'
      });
    });
    // Sort by name
    list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    res.json({ status: 'success', data: list });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 10. POST /api/admin/cookies
// Add a new cookie
router.post('/cookies', async (req, res) => {
  const { name, value, tier, email, password, serverName } = req.body;
  if (!name || !name.trim() || !value || !value.trim()) {
    return res.status(400).json({ status: 'error', message: 'Name and Cookie Value are required.' });
  }

  // Validate tier
  const cookieTier = tier === 'premium' ? 'premium' : 'normal';

  try {
    const cookieId = `ck_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const newCookie = {
      id: cookieId,
      name: name.trim(),
      value: value.trim(),
      serverName: serverName ? serverName.trim() : name.trim(), // Store server name field
      tier: cookieTier,            // ⭐ Store tier in Firestore
      email: email ? email.trim() : '',
      password: password ? password.trim() : '',
      status: 'active',
      failCount: 0,
      requestCount: 0,
      successCount: 0,
      unsuccessCount: 0,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    await db.collection('cookies').doc(cookieId).set(newCookie);
    clearCookieCache();
    res.status(201).json({ status: 'success', message: `Cookie added as ${cookieTier}.`, data: newCookie });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 11. PUT /api/admin/cookies/:id
// Update a cookie's details (or reactivate/fix it)
router.put('/cookies/:id', async (req, res) => {
  const { id } = req.params;
  const { name, value, status, tier, email, password, serverName } = req.body;

  try {
    const docRef = db.collection('cookies').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Cookie not found.' });
    }

    const updates = { updatedAt: new Date() };
    if (name !== undefined) updates.name = name.trim();
    if (email !== undefined) updates.email = email.trim();
    if (password !== undefined) updates.password = password.trim();
    if (serverName !== undefined) updates.serverName = serverName.trim();
    if (value !== undefined) {
      updates.value = value.trim();
      updates.failCount = 0;
      updates.status = 'active';
    } else if (status !== undefined) {
      updates.status = status;
      if (status === 'active') {
        updates.failCount = 0;
      }
    }

    if (req.body.resetStats === true) {
      updates.requestCount = 0;
      updates.successCount = 0;
      updates.unsuccessCount = 0;
      updates.failCount = 0;
    }

    // Allow tier update (admin can switch premium ↔ normal anytime)
    if (tier === 'premium' || tier === 'normal') {
      updates.tier = tier;
    }

    await docRef.update(updates);
    clearCookieCache();
    res.json({ status: 'success', message: 'Cookie updated successfully.' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 11.5. POST /api/admin/cookies/:id/renew
// Automate cookie renewal using Puppeteer login
router.post('/cookies/:id/renew', async (req, res) => {
  const { id } = req.params;

  // Serverless Environment Check
  if (process.env.VERCEL) {
    return res.status(400).json({ 
      status: 'error', 
      message: 'Automatic login is not supported on Serverless Vercel due to runtime size & execution limits. Please run the script locally or on a VPS: "node scratch/auto_login_helper.js"' 
    });
  }

  try {
    const docRef = db.collection('cookies').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Cookie profile not found.' });
    }

    const { email, password } = doc.data();
    if (!email || !password) {
      return res.status(400).json({ 
        status: 'error', 
        message: 'Username/Email and Password are not configured for this cookie in database. Please configure them first.' 
      });
    }

    // Call the Puppeteer script function to perform auto-login
    const freshNdus = await autoLoginTeraBox(email, password);

    if (freshNdus) {
      const updates = {
        value: freshNdus,
        status: 'active',
        failCount: 0,
        unsuccessCount: 0,
        updatedAt: new Date()
      };
      await docRef.update(updates);
      clearCookieCache();
      return res.json({ 
        status: 'success', 
        message: `Successfully renewed cookie and marked active for: ${email}`,
        data: { value: freshNdus } 
      });
    } else {
      return res.status(500).json({ 
        status: 'error', 
        message: `Failed to automate login for ${email}. Check server console for browser execution logs.` 
      });
    }
  } catch (error) {
    console.error('[Admin Cookie Renew]', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 12. DELETE /api/admin/cookies/:id
// Delete a cookie
router.delete('/cookies/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await db.collection('cookies').doc(id).delete();
    clearCookieCache();
    res.json({ status: 'success', message: 'Cookie deleted successfully.' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 12.0 POST /api/admin/cookies/reset-stats
// Reset stats (requests, success, failed counts) for all cookies to 0
router.post('/cookies/reset-stats', async (req, res) => {
  try {
    const snapshot = await db.collection('cookies').get();
    
    // In mock DB or without batch support, update individually or using a batch if available
    const batch = typeof db.batch === 'function' ? db.batch() : null;
    const promises = [];

    snapshot.forEach(doc => {
      const docRef = db.collection('cookies').doc(doc.id);
      const updatePayload = {
        requestCount: 0,
        successCount: 0,
        unsuccessCount: 0,
        failCount: 0,
        updatedAt: new Date()
      };
      if (batch) {
        batch.update(docRef, updatePayload);
      } else {
        promises.push(docRef.update(updatePayload));
      }
    });

    if (batch) {
      await batch.commit();
    } else {
      await Promise.all(promises);
    }

    clearCookieCache();
    res.json({ status: 'success', message: 'All cookie request statistics have been reset to 0.' });
  } catch (error) {
    console.error('[Admin API] Reset stats error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 12.1 POST /api/admin/cookies/:id/verify
// Verify if a cookie is working or expired/defective
router.post('/cookies/:id/verify', async (req, res) => {
  const { id } = req.params;
  try {
    const docRef = db.collection('cookies').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Cookie not found.' });
    }
    
    const cookie = doc.data();
    const ndus = cookie.value;
    
    // Test the cookie strictly without fallbacks
    const { verifyTeraBoxCookie } = require('../utils/terabox');
    
    try {
      // If this throws, the cookie is invalid or blocked
      await verifyTeraBoxCookie(ndus);
    } catch (verifyError) {
      return res.status(400).json({ 
        status: 'error', 
        message: `Verification failed: ${verifyError.message}`,
        errno: verifyError.errno || -1
      });
    }

    // If verification succeeded, reset failCount and ensure status is active
    await docRef.update({
      status: 'active',
      failCount: 0,
      updatedAt: new Date()
    });

    clearCookieCache();
    res.json({
      status: 'success',
      message: 'Cookie verified successfully! Account is active and working.',
      data: {
        status: 'active',
        failCount: 0
      }
    });
  } catch (error) {
    console.error('[Admin API] Cookie verification error:', error.message);
    res.status(500).json({
      status: 'error',
      message: `Verification error: ${error.message}`
    });
  }
});

// 13. PUT /api/admin/plans/:id
// Update premium pricing plans
router.put('/plans/:id', async (req, res) => {
  const { id } = req.params;
  const { price, origPrice } = req.body;

  if (price === undefined || origPrice === undefined) {
    return res.status(400).json({ status: 'error', message: 'price and origPrice are required.' });
  }

  const parsedPrice = parseFloat(price);
  const parsedOrigPrice = parseFloat(origPrice);

  if (isNaN(parsedPrice) || parsedPrice <= 0) {
    return res.status(400).json({ status: 'error', message: 'Price must be a valid positive number.' });
  }
  if (isNaN(parsedOrigPrice) || parsedOrigPrice < parsedPrice) {
    return res.status(400).json({ status: 'error', message: 'Original price must be greater than or equal to the actual price.' });
  }

  try {
    const planRef = db.collection('plans').doc(id);
    const doc = await planRef.get();

    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Plan not found.' });
    }

    await planRef.update({
      price: parsedPrice,
      origPrice: parsedOrigPrice,
      updatedAt: new Date()
    });

    res.json({
      status: 'success',
      message: 'Plan price updated successfully.'
    });
  } catch (error) {
    console.error('[Admin API] Plan update error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 13.1 GET /api/admin/developer-plans
// Fetch developer pricing plans for admin
router.get('/developer-plans', async (req, res) => {
  try {
    const plansRef = db.collection('developer_plans');
    const snapshot = await plansRef.get();
    
    // Seed default developer plans if empty
    if (snapshot.empty) {
      const DEFAULT_DEV_PLANS = [
        {
          id: 'api_monthly',
          name: 'Monthly API Access',
          badge: 'Popular',
          origPrice: 2499,
          price: 1599,
          validityDays: 30,
          requestLimit: 5000,
          allowDownload: true,
          features: [
            '5,000 API requests / month',
            'Uncapped streaming bandwidth',
            'Video parsing & streaming',
            'Download link: Included',
            'VLC, HTML5, Android embedding support'
          ]
        },
        {
          id: 'api_yearly',
          name: 'Yearly API Access',
          badge: 'Best Value',
          origPrice: 19999,
          price: 11999,
          validityDays: 365,
          requestLimit: 60000,
          allowDownload: true,
          features: [
            '60,000 API requests / year',
            'Uncapped streaming bandwidth',
            'Video parsing & streaming',
            'Download link: Included',
            'VLC, HTML5, Android embedding support'
          ]
        }
      ];
      await Promise.all(DEFAULT_DEV_PLANS.map(plan => plansRef.doc(plan.id).set(plan)));
      return res.json({ status: 'success', data: DEFAULT_DEV_PLANS });
    }

    const plans = [];
    snapshot.forEach(doc => {
      plans.push(doc.data());
    });
    
    // Sort plans by validityDays
    plans.sort((a, b) => (a.validityDays || 0) - (b.validityDays || 0));
    res.json({ status: 'success', data: plans });
  } catch (error) {
    console.error('[Admin API] List developer plans error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 13.2 PUT /api/admin/developer-plans/:id
// Update developer pricing plans
router.put('/developer-plans/:id', async (req, res) => {
  const { id } = req.params;
  const { price, origPrice, requestLimit } = req.body;

  if (price === undefined || origPrice === undefined) {
    return res.status(400).json({ status: 'error', message: 'price and origPrice are required.' });
  }

  const parsedPrice = parseFloat(price);
  const parsedOrigPrice = parseFloat(origPrice);

  if (isNaN(parsedPrice) || parsedPrice <= 0) {
    return res.status(400).json({ status: 'error', message: 'Price must be a valid positive number.' });
  }
  if (isNaN(parsedOrigPrice) || parsedOrigPrice < parsedPrice) {
    return res.status(400).json({ status: 'error', message: 'Original price must be greater than or equal to the actual price.' });
  }

  const updates = {
    price: parsedPrice,
    origPrice: parsedOrigPrice,
    updatedAt: new Date()
  };

  if (requestLimit !== undefined) {
    const parsedLimit = parseInt(requestLimit);
    if (!isNaN(parsedLimit) && parsedLimit >= 0) {
      updates.requestLimit = parsedLimit;
      // Also update the features list to show the new request limit text
      const suffix = id === 'api_monthly' ? 'month' : 'year';
      updates.features = [
        `${parsedLimit.toLocaleString()} API requests / ${suffix}`,
        'Uncapped streaming bandwidth',
        'Video parsing & streaming',
        'Download link: Included',
        'VLC, HTML5, Android embedding support'
      ];
    }
  }

  try {
    const planRef = db.collection('developer_plans').doc(id);
    const doc = await planRef.get();

    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Developer plan not found.' });
    }

    await planRef.update(updates);

    res.json({
      status: 'success',
      message: 'Developer plan updated successfully.'
    });
  } catch (error) {
    console.error('[Admin API] Developer plan update error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});


// 14. GET /api/admin/reports
// Fetch all reported videos and details
router.get('/reports', async (req, res) => {
  try {
    const snapshot = await db.collection('reports').get();
    const reports = [];
    snapshot.forEach(doc => {
      reports.push(doc.data());
    });
    // Sort by createdAt descending
    reports.sort((a, b) => {
      const tA = a.createdAt?._seconds || new Date(a.createdAt).getTime();
      const tB = b.createdAt?._seconds || new Date(b.createdAt).getTime();
      return tB - tA;
    });
    res.json({ status: 'success', data: reports });
  } catch (error) {
    console.error('[Admin API] Reports fetch error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 15. POST /api/admin/reports/resolve
// Action: 'public' (mark video as public again) or 'delete' (permanently delete video)
router.post('/reports/resolve', async (req, res) => {
  const { reportId, action } = req.body;
  if (!reportId || !action) {
    return res.status(400).json({ status: 'error', message: 'reportId and action are required.' });
  }

  try {
    const reportRef = db.collection('reports').doc(reportId);
    const reportDoc = await reportRef.get();
    if (!reportDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Report not found.' });
    }

    const { videoId } = reportDoc.data();

    if (action === 'public') {
      // Restore video status to public (or delete the status field)
      const videoRef = db.collection('videos').doc(videoId);
      const videoDoc = await videoRef.get();
      if (videoDoc.exists) {
        await videoRef.update({ status: 'public' });
      }
      await reportRef.update({ status: 'resolved', resolvedAt: new Date() });
      res.json({ status: 'success', message: 'Video status restored to public view.' });
    } else if (action === 'delete') {
      // Delete video document from collection
      await db.collection('videos').doc(videoId).delete();
      await reportRef.update({ status: 'deleted', resolvedAt: new Date() });
      res.json({ status: 'success', message: 'Video permanently deleted from the database.' });
    } else {
      res.status(400).json({ status: 'error', message: 'Invalid action. Must be public or delete.' });
    }
  } catch (error) {
    console.error('[Admin API] Resolve report error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 16. DELETE /api/admin/video/:id
// Delete video cache from Firestore completely
router.delete('/video/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const videoRef = db.collection('videos').doc(id);
    const videoDoc = await videoRef.get();
    if (!videoDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video not found.' });
    }
    await videoRef.delete();
    res.json({ status: 'success', message: 'Video cached record deleted successfully.' });
  } catch (error) {
    console.error('[Admin API] Delete video error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 17. PUT /api/admin/video/:id
// Edit video title and/or upload thumbnail to Cloudflare R2
router.put('/video/:id', upload.single('thumbnail'), async (req, res) => {
  const { id } = req.params;
  const { title } = req.body;

  try {
    const videoRef = db.collection('videos').doc(id);
    const videoDoc = await videoRef.get();
    if (!videoDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video not found.' });
    }

    const updates = {};
    if (title && title.trim()) {
      updates.title = title.trim();
    }

    if (req.file) {
      // Upload thumbnail to R2
      const r2Key = `thumbnails/${id}_${Date.now()}.jpg`;
      console.log(`[Admin API] Uploading thumbnail to R2: ${r2Key}`);
      
      const success = await uploadToR2(r2Key, req.file.buffer, req.file.mimetype || 'image/jpeg');
      if (success) {
        updates.thumbnail = getR2PublicUrl(r2Key);
        console.log(`[Admin API] Thumbnail uploaded successfully to R2. URL: ${updates.thumbnail}`);
      } else {
        return res.status(500).json({ status: 'error', message: 'Failed to upload image to R2 storage.' });
      }
    }

    if (Object.keys(updates).length > 0) {
      await videoRef.update(updates);
    }

    res.json({
      status: 'success',
      message: 'Video updated successfully.',
      data: updates
    });
  } catch (error) {
    console.error('[Admin API] Edit video error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 18. GET /api/admin/settings
// Fetch global system settings (free limit, ads, etc.) for admin
router.get('/settings', async (req, res) => {
  try {
    const doc = await db.collection('settings').doc('global').get();
    const defaultSettings = {
      guestVideoLimit: 5,
      userVideoLimit: 100,
      limitResetDays: 1,
      adsPercentage: 0,
      freeAccessActive: true,
      adsLink: 'https://www.effectivecpmnetwork.com/x4kr5y2q5?key=4798267cd8dced9553dc4fe01d46a87f',
      watchCountToEarn: 3,
      coinsRewardAmount: 5
    };
    const settings = doc.exists ? { ...defaultSettings, ...doc.data() } : defaultSettings;
    res.json({ status: 'success', data: settings });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 19. PUT /api/admin/settings
// Update global system settings
router.put('/settings', async (req, res) => {
  const { guestVideoLimit, userVideoLimit, limitResetDays, adsPercentage, freeAccessActive, adsLink, watchCountToEarn, coinsRewardAmount } = req.body;
  try {
    const updates = {
      guestVideoLimit: parseInt(guestVideoLimit) ?? 5,
      userVideoLimit: parseInt(userVideoLimit) ?? 100,
      limitResetDays: parseFloat(limitResetDays) ?? 1,
      adsPercentage: parseInt(adsPercentage) ?? 0,
      freeAccessActive: freeAccessActive !== false,
      adsLink: adsLink || 'https://www.effectivecpmnetwork.com/x4kr5y2q5?key=4798267cd8dced9553dc4fe01d46a87f',
      watchCountToEarn: parseInt(watchCountToEarn) || 3,
      coinsRewardAmount: parseInt(coinsRewardAmount) || 5,
      updatedAt: new Date()
    };
    await db.collection('settings').doc('global').set(updates, { merge: true });
    try {
      const { clearSettingsCache } = require('../utils/limits');
      clearSettingsCache();
    } catch (e) {
      console.warn('[Admin] Failed to clear settings cache:', e.message);
    }
    res.json({ status: 'success', message: 'Global system settings updated successfully.', data: updates });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// Export both the router and the cookie getters/helpers
module.exports = router;
module.exports.getSystemNdusCookie = getSystemNdusCookie;
module.exports.getActiveCookies = getActiveCookies;
module.exports.getCookiesByTier = getCookiesByTier;
module.exports.selectActiveCookie = selectActiveCookie;
module.exports.selectCookieForUser = selectCookieForUser;
module.exports.clearCookieCache = clearCookieCache;

/**
 * ⚡ Increment the aggregated stats/global document (non-blocking fire-and-forget).
 * Call from registration, /play, /download, and developer-plan routes.
 * @param {{ users?: number, streams?: number, downloads?: number, revenue?: number }} fields
 */
module.exports.incrementGlobalStats = function incrementGlobalStats(fields = {}) {
  try {
    const updates = {};
    if (fields.users) updates.totalUsers = admin.firestore.FieldValue.increment(fields.users);
    if (fields.streams) updates.totalStreams = admin.firestore.FieldValue.increment(fields.streams);
    if (fields.downloads) updates.totalDownloads = admin.firestore.FieldValue.increment(fields.downloads);
    if (fields.revenue) updates.totalRevenue = admin.firestore.FieldValue.increment(fields.revenue);
    if (Object.keys(updates).length > 0) {
      db.collection('stats').doc('global').set(updates, { merge: true })
        .then(() => { _adminStatsCache = null; }) // bust cache on update
        .catch(e => console.warn('[GlobalStats] increment failed:', e.message));
    }
  } catch (err) {
    console.warn('[GlobalStats] incrementGlobalStats error:', err.message);
  }
};
