const express = require('express');
const router = express.Router();
const os = require('os');
const crypto = require('crypto');
const { db, isMock } = require('../config/firebase');
const { checkAuth, restrictTo } = require('../middleware/auth');

// ─── Runtime NDUS Cookie Store ───────────────────────────────────────────────
// Dynamic system cookies config from Firestore database (no in-memory scaling sync issues)
async function getSystemCookies() {
  try {
    const configDoc = await db.collection('system').doc('config').get();
    if (configDoc.exists) {
      const data = configDoc.data();
      return {
        fallback: data.ndusCookie || '',
        premium: Array.isArray(data.premiumCookies) ? data.premiumCookies : [],
        normal: Array.isArray(data.normalCookies) ? data.normalCookies : []
      };
    }
  } catch (err) {
    console.error('[Admin] Error fetching system cookies from Firestore:', err.message);
  }
  return {
    fallback: '',
    premium: [],
    normal: []
  };
}

async function getSystemNdusCookie() {
  const cookies = await getSystemCookies();
  return cookies.fallback;
}

async function selectActiveCookie(user) {
  const cookies = await getSystemCookies();
  const isPremiumUser = user && user.uid !== 'guest';

  if (isPremiumUser) {
    if (cookies.premium.length > 0) {
      // Rotate premium cookies
      const idx = Math.floor(Math.random() * cookies.premium.length);
      console.log(`[Cookies] Selected Premium Cookie ${idx + 1}/${cookies.premium.length} for premium user`);
      return cookies.premium[idx];
    }
    // Fallback to normal cookies if premium list is empty
    if (cookies.normal.length > 0) {
      const idx = Math.floor(Math.random() * cookies.normal.length);
      console.log(`[Cookies] Fallback to Normal Cookie ${idx + 1}/${cookies.normal.length} for premium user`);
      return cookies.normal[idx];
    }
  } else {
    // Guest or free user: use normal cookies
    if (cookies.normal.length > 0) {
      const idx = Math.floor(Math.random() * cookies.normal.length);
      console.log(`[Cookies] Selected Normal Cookie ${idx + 1}/${cookies.normal.length} for guest/free user`);
      return cookies.normal[idx];
    }
  }

  // Final fallback to system main cookie
  console.log(`[Cookies] Fallback to default system cookie`);
  return cookies.fallback || '';
}

// Export getters and helpers so video.js can import and use them
module.exports.getSystemNdusCookie = getSystemNdusCookie;
module.exports.getSystemCookies = getSystemCookies;
module.exports.selectActiveCookie = selectActiveCookie;

// Secure all admin routes
router.use(checkAuth(true));
router.use(restrictTo(['admin']));


// 1. GET /api/admin/stats
// Returns summary statistics for admin dashboard
router.get('/stats', async (req, res) => {
  try {
    // Aggregate Total Users
    const usersSnapshot = await db.collection('users').get();
    const totalUsers = usersSnapshot.size;

    // Aggregate Total Streams, Downloads, and SaaS Revenue
    let totalStreams = 0;
    let totalDownloads = 0;
    let totalRevenue = 0;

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

    // Fallback: Check downloads collection size if stats are empty
    if (totalDownloads === 0) {
      try {
        const dlSnapshot = await db.collection('downloads').get();
        totalDownloads = dlSnapshot.size;
      } catch (_) {}
    }

    // Server Health metrics
    const freeMem = os.freemem();
    const totalMem = os.totalmem();
    const ramUsage = (((totalMem - freeMem) / totalMem) * 100).toFixed(1);

    const serverStatus = {
      uptime: Math.floor(os.uptime()),
      ramUsage: `${ramUsage}%`,
      platform: os.platform(),
      dbConnected: true,
      dbMode: isMock ? 'Local JSON Mock DB' : 'Cloud Firestore'
    };

    res.json({
      status: 'success',
      data: {
        totalUsers,
        totalStreams,
        totalDownloads,
        revenue: `$${totalRevenue.toFixed(2)}`,
        serverStatus
      }
    });
  } catch (error) {
    console.error('[Admin API] Stats fetch error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 2. GET /api/admin/users
// Search and list all users
router.get('/users', async (req, res) => {
  const { query } = req.query;

  try {
    const snapshot = await db.collection('users').get();
    let users = [];
    
    snapshot.forEach(doc => {
      users.push(doc.data());
    });

    if (query) {
      const lowerQuery = query.toLowerCase();
      users = users.filter(u => 
        (u.username || '').toLowerCase().includes(lowerQuery) || 
        (u.email || '').toLowerCase().includes(lowerQuery)
      );
    }

    res.json({ status: 'success', data: users });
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
router.post('/notifications', async (req, res) => {
  const { title, message, type, targetRole } = req.body;

  if (!title || !message || !type || !targetRole) {
    return res.status(400).json({ status: 'error', message: 'All fields are required.' });
  }

  try {
    const notificationId = `nt_${Date.now()}`;
    const notification = {
      id: notificationId,
      title,
      message,
      type, // 'info' | 'alert' | 'news'
      targetRole, // 'all' | 'user' | 'admin'
      createdAt: new Date()
    };

    await db.collection('notifications').doc(notificationId).set(notification);

    res.status(201).json({
      status: 'success',
      message: 'Announcement broadcasted successfully.',
      data: notification
    });
  } catch (error) {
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
  const { status, requestLimit, expiresAt, pricePaid } = req.body;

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
      requestedAt: currentPlan.requestedAt || null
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

// 9. PUT /api/admin/system/cookie
// Update the global TeraBox system cookies config at runtime
router.put('/system/cookie', async (req, res) => {
  const { ndusCookie, premiumCookies, normalCookies } = req.body;

  try {
    const updateData = {
      updatedAt: new Date(),
      updatedBy: req.user?.email || 'admin'
    };

    if (ndusCookie !== undefined) {
      if (ndusCookie.trim().length > 0 && ndusCookie.trim().length < 10) {
        return res.status(400).json({ status: 'error', message: 'A valid fallback ndus cookie value is required.' });
      }
      updateData.ndusCookie = ndusCookie.trim();
    }

    if (premiumCookies !== undefined) {
      if (!Array.isArray(premiumCookies)) {
        return res.status(400).json({ status: 'error', message: 'premiumCookies must be an array of strings.' });
      }
      updateData.premiumCookies = premiumCookies.map(c => String(c).trim()).filter(c => c.length > 5);
    }

    if (normalCookies !== undefined) {
      if (!Array.isArray(normalCookies)) {
        return res.status(400).json({ status: 'error', message: 'normalCookies must be an array of strings.' });
      }
      updateData.normalCookies = normalCookies.map(c => String(c).trim()).filter(c => c.length > 5);
    }

    // Persist to Firestore config document
    await db.collection('system').doc('config').set(updateData, { merge: true });

    res.json({
      status: 'success',
      message: 'System cookies configuration updated successfully.',
      data: {
        ndusCookie: updateData.ndusCookie !== undefined ? updateData.ndusCookie : '',
        premiumCookies: updateData.premiumCookies || [],
        normalCookies: updateData.normalCookies || []
      }
    });
  } catch (error) {
    console.error('[Admin API] Cookie config update error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 10. GET /api/admin/system/cookie
// Get current system cookies config (fallback, premium, and normal lists)
router.get('/system/cookie', async (req, res) => {
  try {
    const cookies = await getSystemCookies();
    const currentCookie = cookies.fallback || '';
    
    // Determine active cookie preview and status based on both fallback and pools
    const hasPremium = cookies.premium.length > 0;
    const hasNormal = cookies.normal.length > 0;
    const hasSystemCookie = !!currentCookie || hasPremium || hasNormal;
    
    let cookiePreview = 'NOT SET';
    if (currentCookie) {
      cookiePreview = `${currentCookie.substring(0, 8)}...${currentCookie.slice(-4)}`;
    } else if (hasPremium || hasNormal) {
      const parts = [];
      if (hasPremium) parts.push(`${cookies.premium.length} Premium`);
      if (hasNormal) parts.push(`${cookies.normal.length} Normal`);
      cookiePreview = `Pool (${parts.join(', ')})`;
    }

    res.json({
      status: 'success',
      data: {
        hasSystemCookie,
        cookiePreview,
        source: hasSystemCookie ? 'Firestore (live)' : 'NOT SET',
        premiumCookies: cookies.premium,
        normalCookies: cookies.normal
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// Export both the router and the cookie getters/helpers
module.exports = router;
module.exports.getSystemNdusCookie = getSystemNdusCookie;
module.exports.getSystemCookies = getSystemCookies;
module.exports.selectActiveCookie = selectActiveCookie;
