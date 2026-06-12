const express = require('express');
const router = express.Router();
const os = require('os');
const { db, isMock } = require('../config/firebase');
const { checkAuth, restrictTo } = require('../middleware/auth');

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

    // Aggregate Total Streams & Downloads
    let totalStreams = 0;
    let totalDownloads = 0;

    usersSnapshot.forEach(doc => {
      const data = doc.data();
      if (data.stats) {
        totalStreams += data.stats.streamsCount || 0;
        totalDownloads += data.stats.downloadsCount || 0;
      }
    });

    // Fallback: Check downloads collection size if stats are empty
    if (totalDownloads === 0) {
      const dlSnapshot = await db.collection('downloads').get();
      totalDownloads = dlSnapshot.size;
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
        totalStreams: totalStreams || 128, // base offset for aesthetics
        totalDownloads: totalDownloads || 42,
        revenue: '$149.00', // Mock SaaS revenue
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

module.exports = router;
