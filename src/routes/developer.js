const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const axios = require('axios');
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { incrementStat } = require('../utils/stats');
const { checkApiKey } = require('../middleware/apiKey');
const { parseTeraBoxLink, buildProxyStreamUrl, buildThumbnailUrl } = require('../utils/terabox');
const { uploadFromUrlToR2, getR2PublicUrl } = require('../utils/r2');
const { parseWithCookieRotation } = require('./video');
const { selectWorkerUrl } = require('../utils/workerPool');

/**
 * Helper to compute unique ID for a video shortUrl or fs_id
 */
function getVideoId(fs_id, shortUrl) {
  const uniqueKey = fs_id ? String(fs_id) : shortUrl;
  return crypto.createHash('md5').update(uniqueKey).digest('hex');
}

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

// 0. GET /api/developer/plans
// Fetch developer API pricing plans (with seeding if empty)
router.get('/plans', async (req, res) => {
  try {
    const plansRef = db.collection('developer_plans');
    const snapshot = await plansRef.get();
    
    if (snapshot.empty) {
      // Seed default plans into DB
      const batchPromises = DEFAULT_DEV_PLANS.map(async (plan) => {
        await plansRef.doc(plan.id).set(plan);
      });
      await Promise.all(batchPromises);
      
      return res.json({
        status: 'success',
        data: DEFAULT_DEV_PLANS
      });
    }
    
    const plans = [];
    snapshot.forEach(doc => {
      plans.push(doc.data());
    });
    
    // Sort plans by validityDays
    plans.sort((a, b) => (a.validityDays || 0) - (b.validityDays || 0));

    res.json({
      status: 'success',
      data: plans
    });
  } catch (error) {
    console.error('[Developer Router] Fetch plans error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to retrieve developer plans config.' });
  }
});

// 1. POST /api/developer/key/request
// Requests a developer plan / API Key
router.post('/key/request', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  try {
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User profile not found.' });
    }

    const userData = userDoc.data();
    if (userData.developerPlan && userData.developerPlan.status === 'active') {
      return res.status(400).json({
        status: 'error',
        message: 'You already have an active Developer API Key subscription.'
      });
    }

    if (userData.developerPlan && userData.developerPlan.status === 'pending') {
      return res.status(400).json({
        status: 'error',
        message: 'Your request for a Developer API Key is already pending admin approval.'
      });
    }

    // Set developer plan request
    const pendingPlan = {
      status: 'pending',
      apiKey: null,
      requestLimit: 0,
      requestUsed: 0,
      pricePaid: 0,
      expiresAt: null,
      requestedAt: new Date()
    };

    await userRef.update({ developerPlan: pendingPlan });

    res.json({
      status: 'success',
      message: 'Developer API Key request submitted successfully. Waiting for admin approval.'
    });
  } catch (error) {
    console.error('[Developer Router] Request error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 1.1 POST /api/developer/key/create-order
// Create a Razorpay Order for Developer Plans
router.post('/key/create-order', checkAuth(true), async (req, res) => {
  const { planId } = req.body;
  if (!planId) {
    return res.status(400).json({ status: 'error', message: 'Invalid or missing developer planId.' });
  }

  try {
    // Fetch plan details from developer_plans database
    const planDoc = await db.collection('developer_plans').doc(planId).get();
    if (!planDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Selected developer plan not found.' });
    }
    const plan = planDoc.data();

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ status: 'error', message: 'Razorpay keys not configured on server.' });
    }

    const amountInPaise = Math.round(plan.price * 100);
    const authHeader = 'Basic ' + Buffer.from(process.env.RAZORPAY_KEY_ID + ':' + process.env.RAZORPAY_KEY_SECRET).toString('base64');

    const orderRes = await axios.post('https://api.razorpay.com/v1/orders', {
      amount: amountInPaise,
      currency: 'INR',
      receipt: `rcpt_dev_${planId}_${Date.now()}`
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
    console.error('[Developer API] Order creation error:', error.response?.data || error.message);
    res.status(500).json({ status: 'error', message: 'Failed to initialize payment gateway order.' });
  }
});

// 1.2 POST /api/developer/key/verify-payment
// Verify Razorpay payment and instantly activate Developer API Key
router.post('/key/verify-payment', checkAuth(true), async (req, res) => {
  const { planId, orderId, paymentId, signature } = req.body;
  const uid = req.user.uid;

  if (!planId || !orderId || !paymentId || !signature) {
    return res.status(400).json({ status: 'error', message: 'Missing payment verification parameters.' });
  }

  try {
    // Fetch plan details from developer_plans database
    const planDoc = await db.collection('developer_plans').doc(planId).get();
    if (!planDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Selected developer plan not found.' });
    }
    const plan = planDoc.data();

    if (!process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ status: 'error', message: 'Razorpay keys not configured on server.' });
    }

    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(orderId + "|" + paymentId)
      .digest('hex');

    if (expectedSignature !== signature) {
      return res.status(400).json({ status: 'error', message: 'Payment verification failed: invalid signature.' });
    }

    const validityDays = plan.validityDays || 30;
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + validityDays);

    const apiKey = 'ts_live_' + crypto.randomBytes(20).toString('hex');

    const developerPlan = {
      planId,
      status: 'active',
      apiKey,
      requestLimit: plan.requestLimit || 5000,
      requestUsed: 0,
      pricePaid: plan.price,
      expiresAt,
      allowDownload: plan.allowDownload !== false,
      orderId,
      paymentId,
      verifiedAt: new Date()
    };

    const userRef = db.collection('users').doc(uid);
    await userRef.update({
      apiKey,
      developerPlan
    });
    await incrementStat('totalRevenue', plan.price || 0);

    res.json({
      status: 'success',
      message: 'Developer API subscription activated successfully!',
      data: {
        developerPlan,
        apiKey
      }
    });
  } catch (error) {
    console.error('[Developer API] Payment verification error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to complete developer API upgrade.' });
  }
});

// 2. GET /api/developer/profile
// Fetches the logged-in user's developer subscription details
router.get('/profile', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  try {
    const userDoc = await db.collection('users').doc(uid).get();
    if (!userDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'User profile not found.' });
    }

    const userData = userDoc.data();
    res.json({
      status: 'success',
      data: {
        developerPlan: userData.developerPlan || { status: 'inactive' },
        apiKey: userData.apiKey || null
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 3. GET /api/developer/parse
// Third-party API endpoint to parse TeraBox links using an API Key
router.get('/parse', checkApiKey, async (req, res) => {
  const { url } = req.query;

  if (!url) {
    return res.status(400).json({ status: 'error', message: 'Url query parameter is required.' });
  }

  try {
    const workerUrl = selectWorkerUrl();
    const { parsedData, activeCookie } = await parseWithCookieRotation(url, null, null, { workerUrl });
    const videoId = getVideoId(parsedData.fs_id, parsedData.shortUrl);

    // Build the secure streaming proxy URL (with token and filename)
    const host = req.get('host');
    const protocol = req.protocol;
    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, parsedData.dlink, activeCookie, parsedData.title, null, null, workerUrl);

    // Upload thumbnail immediately to Cloudflare R2
    const r2Key = `thumbnails/${videoId}.jpg`;
    let finalThumbnailUrl = buildThumbnailUrl(protocol, host, videoId);
    
    if (parsedData.thumbnail) {
      console.log(`[Developer API] Uploading thumbnail to R2 for video ${videoId}...`);
      const success = await uploadFromUrlToR2(parsedData.thumbnail, r2Key);
      if (success) {
        finalThumbnailUrl = getR2PublicUrl(r2Key);
        console.log(`[Developer API] Thumbnail uploaded successfully. R2 URL: ${finalThumbnailUrl}`);
      }
    }

    // Prepare Firestore Cache Object (only store non-expiring metadata and Raw URL)
    const videoCache = {
      id: videoId,
      shortUrl: parsedData.shortUrl,
      rawUrl: url,
      fs_id: parsedData.fs_id || "",
      title: parsedData.title,
      size: parsedData.size,
      thumbnail: finalThumbnailUrl,
      parsedAt: new Date(),
      viewsCount: 0,
      downloadsCount: 0,
      likesCount: 0,
      isFeatured: false
    };

    // Cache to Firestore, only insert if not exists to avoid overwriting view counts
    const videoRef = db.collection('videos').doc(videoId);
    const doc = await videoRef.get();
    if (!doc.exists) {
      await videoRef.set(videoCache);
      console.log(`[Developer API] Registered video ${videoId} in Firestore during parsing.`);
    } else {
      // update non-expiring metadata
      const curData = doc.data();
      const updates = {
        rawUrl: url,
        parsedAt: new Date()
      };
      if (!curData.thumbnail || curData.thumbnail.includes('/api/video/thumbnail/') || curData.thumbnail.includes('picsum.photos')) {
        updates.thumbnail = finalThumbnailUrl;
      }
      await videoRef.update(updates);
      console.log(`[Developer API] Updated video ${videoId} metadata in Firestore.`);
    }

    const responseData = {
      id: videoId,
      shortUrl: parsedData.shortUrl,
      rawUrl: url,
      title: parsedData.title,
      size: parsedData.size,
      thumbnail: finalThumbnailUrl,
      streamUrl: proxyStreamUrl
    };

    const allowDownload = req.user.developerPlan && req.user.developerPlan.allowDownload !== false;
    if (allowDownload) {
      responseData.dlink = parsedData.dlink;
    }

    res.json({
      status: 'success',
      data: responseData
    });
  } catch (error) {
    console.error('[Developer API] Parse error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

module.exports = router;
