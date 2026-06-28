const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const { db, admin } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');

// Helper to parse Firestore Timestamp / serialized Timestamp / string / Date objects
const parseExpiryDate = (exp) => {
  if (!exp) return new Date();
  if (typeof exp.toDate === 'function') {
    return exp.toDate();
  }
  if (exp.seconds) {
    return new Date(exp.seconds * 1000);
  }
  if (exp._seconds) {
    return new Date(exp._seconds * 1000);
  }
  return new Date(exp);
};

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
    
    // Determine duration based on plan name
    let durationDays = 30; // default to 30 days
    if (planName && (planName.toLowerCase().includes('weekly') || planName.toLowerCase().includes('7 days'))) {
      durationDays = 7;
    } else if (planName && planName.toLowerCase().includes('lifetime')) {
      durationDays = 36500; // 100 years
    }

    let baseDate = new Date();
    if (req.user && req.user.role === 'premium' && req.user.premiumPlan && req.user.premiumPlan.expiresAt) {
      const currentExpiry = parseExpiryDate(req.user.premiumPlan.expiresAt);
      
      if (!isNaN(currentExpiry.getTime()) && currentExpiry > baseDate) {
        baseDate = currentExpiry;
      }
    }

    const expiresAt = new Date(baseDate);
    expiresAt.setDate(expiresAt.getDate() + durationDays);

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
      message: 'Successfully upgraded/extended Premium!',
      data: updatedDoc.data()
    });
  } catch (error) {
    console.error('[Users API] Premium upgrade/extend error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to complete premium upgrade.' });
  }
});

// Default plans array for database initialization
const DEFAULT_PLANS = [
  {
    id: 'weekly',
    name: '7 Days Premium',
    badge: 'Best for Trial',
    origPrice: 149,
    price: 49,
    features: [
      'Early access To TeraBox Viral Products',
      '1 Million+ Viral Content',
      'Ad-Free Experience',
      'HD Quality Playback',
      'Fast Download Speeds',
      'Bookmark Videos (100 Max)'
    ],
    popular: false,
    color: 'border-[#2d3139] bg-[#16181d]/80',
    btnColor: 'bg-[#7c3aed] hover:bg-[#6d28d9] text-white',
    btnText: 'Pay with UPI'
  },
  {
    id: 'pro',
    name: '30 Days Premium',
    badge: 'Most Popular',
    origPrice: 249,
    price: 99,
    features: [
      'Everything In Weekly Plan',
      'Early Access To Exclusive Viral Contents',
      '1 Million+ Viral Content',
      'Ad-Free Experience',
      'Unlimited Bookmarks',
      'Early Access To New Features'
    ],
    popular: true,
    color: 'border-[#fbbf24] bg-[#1a150b]/90 ring-1 ring-[#fbbf24]/50 shadow-xl shadow-amber-500/5',
    btnColor: 'bg-[#f97316] hover:bg-[#ea580c] text-white font-extrabold',
    btnText: 'Pay with UPI'
  },
  {
    id: 'lifetime',
    name: 'Lifetime Premium',
    badge: 'Best Value',
    origPrice: 999,
    price: 299,
    features: [
      'Everything in Monthly Plan',
      'Early Access To Exclusive Viral Contents',
      'Lifetime + Viral Content'
    ],
    popular: false,
    color: 'border-[#ec4899]/50 bg-[#1e131d]/80 ring-1 ring-[#ec4899]/30',
    btnColor: 'bg-[#ec4899] hover:bg-[#db2777] text-white',
    btnText: 'Pay with UPI'
  }
];

// 5. GET /api/users/plans
// Fetch current premium pricing plans
router.get('/plans', checkAuth(false), async (req, res) => {
  try {
    const plansRef = db.collection('plans');
    const snapshot = await plansRef.get();
    
    if (snapshot.empty) {
      // Seed default plans into DB
      const batchPromises = DEFAULT_PLANS.map(async (plan) => {
        await plansRef.doc(plan.id).set(plan);
      });
      await Promise.all(batchPromises);
      
      return res.json({
        status: 'success',
        data: DEFAULT_PLANS
      });
    }
    
    const plans = [];
    snapshot.forEach(doc => {
      plans.push(doc.data());
    });
    
    // Sort plans: weekly, pro, lifetime
    const orderMap = { weekly: 1, pro: 2, lifetime: 3 };
    plans.sort((a, b) => (orderMap[a.id] || 99) - (orderMap[b.id] || 99));

    res.json({
      status: 'success',
      data: plans
    });
  } catch (error) {
    console.error('[Users API] Fetch plans error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to retrieve plans config.' });
  }
});

// 6. POST /api/users/create-order
// Create a real Razorpay Order based on selected plan
router.post('/create-order', checkAuth(true), async (req, res) => {
  const { planId } = req.body;
  if (!planId) {
    return res.status(400).json({ status: 'error', message: 'planId is required.' });
  }

  try {
    // Fetch plan details from plans database
    const planDoc = await db.collection('plans').doc(planId).get();
    if (!planDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Selected plan not found.' });
    }
    const plan = planDoc.data();

    // Verify key configuration
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ status: 'error', message: 'Razorpay keys not configured on server.' });
    }

    const amountInPaise = Math.round(plan.price * 100);
    const authHeader = 'Basic ' + Buffer.from(process.env.RAZORPAY_KEY_ID + ':' + process.env.RAZORPAY_KEY_SECRET).toString('base64');

    const orderRes = await axios.post('https://api.razorpay.com/v1/orders', {
      amount: amountInPaise,
      currency: 'INR',
      receipt: `rcpt_${planId}_${Date.now()}`
    }, {
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/json'
      }
    });

    res.json({
      status: 'success',
      data: {
        orderId: orderRes.data.id,
        amount: orderRes.data.amount,
        keyId: process.env.RAZORPAY_KEY_ID,
        currency: 'INR'
      }
    });
  } catch (error) {
    console.error('[Payments API] Razorpay order creation error:', error.response?.data || error.message);
    res.status(500).json({ status: 'error', message: 'Failed to initialize payment gateway order.' });
  }
});

// 7. POST /api/users/verify-payment
// Verify Razorpay signature and activate premium plan
router.post('/verify-payment', checkAuth(true), async (req, res) => {
  const { planId, orderId, paymentId, signature } = req.body;
  const uid = req.user.uid;

  if (!planId || !orderId || !paymentId || !signature) {
    return res.status(400).json({ status: 'error', message: 'Missing payment verification parameters.' });
  }

  try {
    // Fetch plan details from plans database
    const planDoc = await db.collection('plans').doc(planId).get();
    if (!planDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Selected plan not found.' });
    }
    const plan = planDoc.data();

    // Verify key configuration
    if (!process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ status: 'error', message: 'Razorpay keys not configured on server.' });
    }

    // Verify Razorpay signature
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(orderId + "|" + paymentId)
      .digest('hex');

    if (expectedSignature !== signature) {
      return res.status(400).json({ status: 'error', message: 'Payment verification failed: invalid signature.' });
    }

    // Calculation of expiration date
    let durationDays = 30; // default to 30 days
    if (planId === 'weekly') durationDays = 7;
    else if (planId === 'lifetime') durationDays = 36500; // 100 years

    let baseDate = new Date();
    if (req.user && req.user.role === 'premium' && req.user.premiumPlan && req.user.premiumPlan.expiresAt) {
      const currentExpiry = parseExpiryDate(req.user.premiumPlan.expiresAt);
      
      if (!isNaN(currentExpiry.getTime()) && currentExpiry > baseDate) {
        baseDate = currentExpiry;
      }
    }

    const expiresAt = new Date(baseDate);
    expiresAt.setDate(expiresAt.getDate() + durationDays);

    const userRef = db.collection('users').doc(uid);
    const premiumPlan = {
      planId: planId,
      planName: plan.name,
      status: 'active',
      pricePaid: plan.price,
      expiresAt: expiresAt,
      orderId: orderId,
      paymentId: paymentId,
      verifiedAt: new Date()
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
      message: 'Payment verified and upgraded to Premium successfully!',
      data: updatedDoc.data()
    });
  } catch (error) {
    console.error('[Payments API] Razorpay payment verification error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to complete premium upgrade.' });
  }
});

// 8. POST /api/users/claim-premium
// Claim free premium with coins
router.post('/claim-premium', checkAuth(true), async (req, res) => {
  const { claimType } = req.body;
  const uid = req.user.uid;

  if (req.user.role === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest profiles cannot claim rewards.' });
  }

  // Validate claimType and determine required coins and duration
  let requiredCoins = 0;
  let durationDays = 0;
  let planName = '';

  if (claimType === '1day') {
    requiredCoins = 10;
    durationDays = 1;
    planName = '1 Day Free Premium';
  } else if (claimType === '7days') {
    requiredCoins = 50;
    durationDays = 7;
    planName = '7 Days Free Premium';
  } else if (claimType === '30days') {
    requiredCoins = 100;
    durationDays = 30;
    planName = '30 Days Free Premium';
  } else {
    return res.status(400).json({ status: 'error', message: 'Invalid claim type. Choose 1day, 7days, or 30days.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();
    
    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User profile not found.' });
    }

    const userData = userDoc.data();
    const currentCoins = userData.coins || 0;

    if (currentCoins < requiredCoins) {
      return res.status(400).json({ 
        status: 'error', 
        message: `Insufficient coins. You need ${requiredCoins} coins to claim this reward, but you only have ${currentCoins}.` 
      });
    }

    // Determine the base date from which to extend premium
    let baseExpiry = new Date();
    if (userData.role === 'premium' && userData.premiumPlan && userData.premiumPlan.expiresAt) {
      const exp = userData.premiumPlan.expiresAt;
      const expDate = parseExpiryDate(exp);
      if (!isNaN(expDate.getTime()) && expDate > baseExpiry) {
        baseExpiry = expDate;
      }
    }

    // Add days to base date
    const expiresAt = new Date(baseExpiry);
    expiresAt.setDate(expiresAt.getDate() + durationDays);

    const premiumPlan = {
      planId: `claimed_${claimType}`,
      planName: planName,
      status: 'active',
      pricePaid: 0,
      expiresAt: expiresAt,
      claimedAt: new Date()
    };

    // Deduct coins and update premium state
    const newCoins = currentCoins - requiredCoins;
    await userRef.update({
      role: 'premium',
      coins: newCoins,
      premiumPlan: premiumPlan,
      coinHistory: admin.firestore.FieldValue.arrayUnion({
        type: 'claim',
        amount: requiredCoins,
        planName: planName,
        timestamp: new Date()
      })
    });

    const updatedDoc = await userRef.get();

    res.json({
      status: 'success',
      message: `Successfully claimed ${planName}!`,
      data: updatedDoc.data()
    });
  } catch (error) {
    console.error('[Users API] Premium claim error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to claim premium reward.' });
  }
});

// 8.5 POST /api/users/claim-ad-reward
// Record ad view and reward coins when limit is met
router.post('/claim-ad-reward', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (req.user.role === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest profiles cannot earn coin rewards.' });
  }

  try {
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();
    
    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User profile not found.' });
    }

    const userData = userDoc.data();
    
    // Cooldown check (prevent spamming: 1 ad watch every 10 seconds minimum)
    const now = Date.now();
    const lastAdWatchTime = userData.lastAdWatchTime ? new Date(userData.lastAdWatchTime).getTime() : 0;
    if (now - lastAdWatchTime < 10000) {
      return res.status(429).json({ 
        status: 'error', 
        message: 'Please wait at least 10 seconds between ad views.' 
      });
    }

    const { getGlobalSettings } = require('../utils/limits');
    const globalSettings = await getGlobalSettings();

    const watchCountToEarn = globalSettings.watchCountToEarn || 3;
    const coinsRewardAmount = globalSettings.coinsRewardAmount || 5;

    let currentAdCount = (userData.adWatchCount || 0) + 1;
    let coinsEarned = 0;
    let rewarded = false;
    let currentCoins = userData.coins || 0;

    const updates = {
      adWatchCount: currentAdCount,
      lastAdWatchTime: new Date()
    };

    if (currentAdCount >= watchCountToEarn) {
      updates.adWatchCount = 0;
      updates.coins = currentCoins + coinsRewardAmount;
      currentCoins += coinsRewardAmount;
      coinsEarned = coinsRewardAmount;
      rewarded = true;
      updates.coinHistory = admin.firestore.FieldValue.arrayUnion({
        type: 'earn_ad',
        amount: coinsRewardAmount,
        timestamp: new Date()
      });
    }

    await userRef.update(updates);

    res.json({
      status: 'success',
      rewarded,
      coinsEarned,
      adWatchCount: updates.adWatchCount,
      watchCountToEarn,
      coins: currentCoins,
      message: rewarded 
        ? `Congratulations! You watched ${watchCountToEarn} ads and earned ${coinsRewardAmount} coins!` 
        : `Ad watch recorded. Watch ${watchCountToEarn - currentAdCount} more ads to earn coins.`
    });
  } catch (error) {
    console.error('[Users API] Ad claim reward error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to record ad view.' });
  }
});


// 9. GET /api/users/settings
// Fetch global system settings (free limit, ads, etc.)
router.get('/settings', async (req, res) => {
  try {
    const { getGlobalSettings } = require('../utils/limits');
    const settings = await getGlobalSettings();
    res.json({ status: 'success', data: settings });
  } catch (error) {
    console.error('[Users API] Get settings error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to retrieve system settings.' });
  }
});

module.exports = router;

