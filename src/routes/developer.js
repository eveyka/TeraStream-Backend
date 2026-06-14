const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { checkApiKey } = require('../middleware/apiKey');
const { parseTeraBoxLink, buildProxyStreamUrl, buildThumbnailUrl } = require('../utils/terabox');
const { uploadFromUrlToR2, getR2PublicUrl } = require('../utils/r2');
const { parseWithCookieRotation } = require('./video');

/**
 * Helper to compute unique ID for a video shortUrl or fs_id
 */
function getVideoId(fs_id, shortUrl) {
  const uniqueKey = fs_id ? String(fs_id) : shortUrl;
  return crypto.createHash('md5').update(uniqueKey).digest('hex');
}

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
    const { parsedData, activeCookie } = await parseWithCookieRotation(url);
    const videoId = getVideoId(parsedData.fs_id, parsedData.shortUrl);

    // Build the secure streaming proxy URL (with token and filename)
    const host = req.get('host');
    const protocol = req.protocol;
    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, parsedData.dlink, activeCookie, parsedData.title);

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

    res.json({
      status: 'success',
      data: {
        id: videoId,
        shortUrl: parsedData.shortUrl,
        rawUrl: url,
        title: parsedData.title,
        size: parsedData.size,
        thumbnail: finalThumbnailUrl,
        streamUrl: proxyStreamUrl,
        dlink: parsedData.dlink
      }
    });
  } catch (error) {
    console.error('[Developer API] Parse error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

module.exports = router;
