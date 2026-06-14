const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');

// 1. GET /api/users/profile
// Get current user profile
router.get('/profile', checkAuth(true), async (req, res) => {
  res.json({
    status: 'success',
    data: req.user
  });
});

// 2. PUT /api/users/profile
// Update user profile info (username, avatarUrl)
router.put('/profile', checkAuth(true), async (req, res) => {
  const { username, avatarUrl } = req.body;
  const uid = req.user.uid;

  if (req.user.role === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest profiles cannot be edited.' });
  }

  const updates = {};
  if (username && username.trim()) updates.username = username.trim();
  if (avatarUrl && avatarUrl.trim()) updates.avatarUrl = avatarUrl.trim();

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ status: 'error', message: 'No valid update fields provided.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    await userRef.update(updates);

    res.json({
      status: 'success',
      message: 'Profile updated successfully.',
      data: {
        ...req.user,
        ...updates
      }
    });
  } catch (error) {
    console.error('[Users API] Profile update error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to update user profile.' });
  }
});

// 3. DELETE /api/users/profile
// Delete user profile
router.delete('/profile', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (req.user.role === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest profiles cannot be deleted.' });
  }

  try {
    // Remove from users collection
    await db.collection('users').doc(uid).delete();
    
    // In production, we'd also delete their auth record using firebase-admin auth.deleteUser(uid)
    res.json({
      status: 'success',
      message: 'User profile deleted successfully.'
    });
  } catch (error) {
    console.error('[Users API] Profile deletion error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to delete user profile.' });
  }
});

// 4. POST /api/users/upgrade-premium
// Upgrade user to premium status (simulated success)
router.post('/upgrade-premium', checkAuth(true), async (req, res) => {
  const { planName, pricePaid } = req.body;
  const uid = req.user.uid;

  if (req.user.role === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest profiles cannot be upgraded.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // 30 days validity

    const premiumPlan = {
      planName: planName || 'Pro Plan',
      status: 'active',
      pricePaid: parseFloat(pricePaid) || 99,
      expiresAt: expiresAt
    };

    // Update user's role to premium and store plan details
    await userRef.update({
      role: 'premium',
      premiumPlan: premiumPlan
    });

    // Fetch updated profile
    const updatedDoc = await userRef.get();
    
    res.json({
      status: 'success',
      message: 'Successfully upgraded to Premium!',
      data: updatedDoc.data()
    });
  } catch (error) {
    console.error('[Users API] Premium upgrade error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to complete premium upgrade.' });
  }
});

module.exports = router;

