const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { checkApiKey } = require('../middleware/apiKey');
const { parseTeraBoxLink, buildProxyStreamUrl } = require('../utils/terabox');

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
 
/**
 * Helper to build dynamic HLS and original qualities URLs map
 */
function getQualitiesMap(protocol, host, dlink, ndus, title, shortUrl, uk, shareid, fs_id, sign, timestamp, randsk) {
  const original = buildProxyStreamUrl(protocol, host, dlink, ndus, title, shortUrl, uk, shareid, fs_id, sign, timestamp, randsk);
  const buildHlsUrl = (quality) => {
    return original.includes('?') 
      ? `${original}&quality=${quality}` 
      : `${original}?quality=${quality}`;
  };
  return {
    'Original': original,
    '1080p': buildHlsUrl('1080'),
    '720p': buildHlsUrl('720'),
    '480p': buildHlsUrl('480')
  };
}

// 3. GET /api/developer/parse
// Third-party API endpoint to parse TeraBox links using an API Key
router.get('/parse', checkApiKey, async (req, res) => {
  const { url } = req.query;
 
  if (!url) {
    return res.status(400).json({ status: 'error', message: 'Url query parameter is required.' });
  }
 
  const activeNdus = process.env.TERABOX_NDUS_COOKIE || '';
 
  try {
    const parsedData = await parseTeraBoxLink(url, activeNdus);
    const videoId = getVideoId(parsedData.fs_id, parsedData.shortUrl);
 
    // Build the secure streaming proxy URL (with token and filename)
    const host = req.get('host');
    const protocol = req.protocol;
    const proxyStreamUrl = buildProxyStreamUrl(
      protocol,
      host,
      parsedData.dlink,
      activeNdus,
      parsedData.title,
      parsedData.shortUrl,
      parsedData.uk,
      parsedData.shareid,
      parsedData.fs_id,
      parsedData.sign,
      parsedData.timestamp,
      parsedData.randsk
    );
 
    // Prepare Firestore Cache Object
    const videoCache = {
      id: videoId,
      shortUrl: parsedData.shortUrl,
      fs_id: parsedData.fs_id || "",
      title: parsedData.title,
      size: parsedData.size,
      thumbnail: parsedData.thumbnail,
      streamUrl: proxyStreamUrl,
      dlink: parsedData.dlink,
      uk: parsedData.uk || "",
      shareid: parsedData.shareid || "",
      sign: parsedData.sign || "",
      timestamp: parsedData.timestamp || "",
      randsk: parsedData.randsk || "",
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
    } else {
      await videoRef.update({
        dlink: parsedData.dlink,
        streamUrl: proxyStreamUrl,
        uk: parsedData.uk || "",
        shareid: parsedData.shareid || "",
        sign: parsedData.sign || "",
        timestamp: parsedData.timestamp || "",
        randsk: parsedData.randsk || "",
        parsedAt: new Date()
      });
    }
 
    res.json({
      status: 'success',
      data: {
        id: videoId,
        title: parsedData.title,
        size: parsedData.size,
        thumbnail: parsedData.thumbnail,
        streamUrl: proxyStreamUrl,
        dlink: parsedData.dlink,
        qualities: getQualitiesMap(
          protocol,
          host,
          parsedData.dlink,
          activeNdus,
          parsedData.title,
          parsedData.shortUrl,
          parsedData.uk,
          parsedData.shareid,
          parsedData.fs_id,
          parsedData.sign,
          parsedData.timestamp,
          parsedData.randsk
        )
      }
    });
  } catch (error) {
    console.error('[Developer API] Parse error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

module.exports = router;
