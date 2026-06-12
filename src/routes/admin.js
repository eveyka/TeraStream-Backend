const express = require('express');
const router = express.Router();
const os = require('os');
const crypto = require('crypto');
const { db, isMock } = require('../config/firebase');
const { checkAuth, restrictTo } = require('../middleware/auth');

// ─── Runtime NDUS Cookie Store ───────────────────────────────────────────────
// Allows admin to update the system TeraBox session cookie live without redeploy.
// Loaded from Firestore on first use (if available), falls back to .env value.
let runtimeNdusCookie = process.env.TERABOX_NDUS_COOKIE || '';
let runtimeNdusLoaded = false;

async function getSystemNdusCookie() {
  if (!runtimeNdusLoaded) {
    try {
      const configDoc = await db.collection('system').doc('config').get();
      if (configDoc.exists && configDoc.data().ndusCookie) {
        runtimeNdusCookie = configDoc.data().ndusCookie;
        console.log('[Admin] Loaded system ndus cookie from Firestore config.');
      }
    } catch (_) {}
    runtimeNdusLoaded = true;
  }
  return runtimeNdusCookie;
}

// Export getter so video.js can import and use it
module.exports.getSystemNdusCookie = getSystemNdusCookie;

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
// Update the global TeraBox ndus session cookie at runtime (no redeploy needed)
router.put('/system/cookie', async (req, res) => {
  const { ndusCookie } = req.body;

  if (!ndusCookie || ndusCookie.trim().length < 10) {
    return res.status(400).json({ status: 'error', message: 'A valid ndus cookie value is required.' });
  }

  try {
    // Update in-memory store immediately
    runtimeNdusCookie = ndusCookie.trim();
    runtimeNdusLoaded = true;

    // Persist to Firestore so it survives cold starts
    await db.collection('system').doc('config').set({
      ndusCookie: runtimeNdusCookie,
      updatedAt: new Date(),
      updatedBy: req.user?.email || 'admin'
    }, { merge: true });

    res.json({
      status: 'success',
      message: 'System TeraBox cookie updated successfully. New cookie is now active.'
    });
  } catch (error) {
    console.error('[Admin API] Cookie update error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 10. GET /api/admin/system/cookie
// Get current system cookie status (masked for security)
router.get('/system/cookie', async (req, res) => {
  try {
    const currentCookie = runtimeNdusCookie || process.env.TERABOX_NDUS_COOKIE || '';
    res.json({
      status: 'success',
      data: {
        hasSystemCookie: !!currentCookie,
        cookiePreview: currentCookie ? `${currentCookie.substring(0, 8)}...${currentCookie.slice(-4)}` : 'NOT SET',
        source: runtimeNdusLoaded && runtimeNdusCookie !== process.env.TERABOX_NDUS_COOKIE ? 'Firestore (live)' : 'Environment (.env)'
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// Export both the router and the cookie getter
module.exports = router;
module.exports.getSystemNdusCookie = getSystemNdusCookie;
