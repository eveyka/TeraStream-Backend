const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');

// 1. GET /api/notifications
// Fetch updates, alerts, and news based on user role
router.get('/', checkAuth(false), async (req, res) => {
  const role = req.user ? req.user.role : 'guest';

  try {
    const snapshot = await db.collection('notifications').get();
    const notifications = [];

    snapshot.forEach(doc => {
      const n = doc.data();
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
      const dateA = a.createdAt?._seconds || new Date(a.createdAt).getTime();
      const dateB = b.createdAt?._seconds || new Date(b.createdAt).getTime();
      return dateB - dateA;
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
