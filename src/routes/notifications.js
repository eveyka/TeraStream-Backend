const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');

// Default notifications array for database seeding
const DEFAULT_NOTIFICATIONS = [
  {
    id: 'welcome',
    title: 'Welcome to TeraStream! 🚀',
    message: 'We are thrilled to launch TeraStream, your premium portal for instant online streaming and downloading of TeraBox links! Paste your link above and start playing immediately without downloading any app.',
    type: 'news',
    targetRole: 'all',
    createdAt: new Date()
  },
  {
    id: 'coins-rewards',
    title: 'Earn Free Premium via Coins! 🪙',
    message: 'Now watch videos to earn Coins! For every video you stream, you get 1 Coin. Collect 10 coins for a 1-day Premium, 50 coins for a 7-day Premium, or 100 coins for a 30-day Premium. Go to user profile and claim your rewards today!',
    type: 'alert',
    targetRole: 'all',
    createdAt: new Date(Date.now() - 3600000 * 2) // 2 hours ago
  },
  {
    id: 'premium-plans',
    title: 'Premium Memberships Starting at ₹49! 👑',
    message: 'Get early access to exclusive trending contents, high-speed multi-threaded downloads, 1080P/Full HD streams, and a completely ad-free experience. Upgrade to premium today from the Buy Premium section!',
    type: 'info',
    targetRole: 'all',
    createdAt: new Date(Date.now() - 3600000 * 24) // 1 day ago
  }
];

// Server-side in-memory cache for notifications (10 min TTL)
let _notificationsSnapshotCache = null;
let _notificationsCacheTs = 0;
const NOTIF_TTL_MS = 10 * 60 * 1000; // 10 minutes

// 1. GET /api/notifications
// Fetch updates, alerts, and news based on user role
router.get('/', checkAuth(false), async (req, res) => {
  const role = req.user ? req.user.role : 'guest';

  try {
    const now = Date.now();
    let docs = [];

    if (_notificationsSnapshotCache && (now - _notificationsCacheTs < NOTIF_TTL_MS)) {
      docs = _notificationsSnapshotCache;
    } else {
      const notificationsRef = db.collection('notifications');
      const snapshot = await notificationsRef.where('byAdmin', '==', true).get();
      docs = snapshot.docs.map(doc => doc.data());
      _notificationsSnapshotCache = docs;
      _notificationsCacheTs = now;
    }

    const notifications = [];

    docs.forEach(n => {
      // Filter based on user role
      if (n.targetRole === 'all') {
        notifications.push(n);
      } else if (role === 'user' && n.targetRole === 'user') {
        notifications.push(n);
      } else if (role === 'admin' && (n.targetRole === 'user' || n.targetRole === 'admin')) {
        notifications.push(n);
      }
    });

    // Sort by created time descending
    notifications.sort((a, b) => {
      const timeA = a.createdAt?._seconds 
        ? a.createdAt._seconds * 1000 
        : a.createdAt?.seconds 
          ? a.createdAt.seconds * 1000 
          : new Date(a.createdAt).getTime();
      const timeB = b.createdAt?._seconds 
        ? b.createdAt._seconds * 1000 
        : b.createdAt?.seconds 
          ? b.createdAt.seconds * 1000 
          : new Date(b.createdAt).getTime();
      return timeB - timeA;
    });

    res.json({
      status: 'success',
      data: notifications
    });
  } catch (error) {
    console.error('[Notifications API] Get error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 2. POST /api/notifications/read
// Mark a notification as read (optional operation, returns success)
router.post('/read', checkAuth(true), async (req, res) => {
  const { notificationId } = req.body;

  if (!notificationId) {
    return res.status(400).json({ status: 'error', message: 'notificationId is required.' });
  }

  res.json({
    status: 'success',
    message: 'Notification marked as read.'
  });
});

module.exports = router;
