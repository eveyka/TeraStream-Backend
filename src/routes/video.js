const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const { parseTeraBoxLink } = require('../utils/terabox');
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');

// Default system cookie fallback from environment
const DEFAULT_NDUS = process.env.TERABOX_NDUS_COOKIE || '';

/**
 * Helper to compute unique ID for a video shortUrl
 */
function getVideoId(shortUrl) {
  return crypto.createHash('md5').update(shortUrl).digest('hex');
}

// 1. POST /api/video/parse
// Parses a TeraBox share link
router.post('/parse', checkAuth(false), async (req, res) => {
  const { url, ndus: userNdus } = req.body;
  
  if (!url) {
    return res.status(400).json({ status: 'error', message: 'Share URL is required.' });
  }

  // Determine cookie: custom cookie from request body/headers OR system cookie
  const activeNdus = userNdus || req.headers['x-terabox-cookie'] || DEFAULT_NDUS;

  if (!activeNdus) {
    return res.status(400).json({
      status: 'error',
      message: 'TeraBox session cookie (ndus) is missing. Set it in settings or provide a system fallback.'
    });
  }

  try {
    const parsedData = await parseTeraBoxLink(url, activeNdus);
    const videoId = getVideoId(parsedData.shortUrl);

    // Build the streaming proxy URL pointing to our current server
    const host = req.get('host');
    const protocol = req.protocol;
    const proxyStreamUrl = `${protocol}://${host}/api/video/stream?url=${encodeURIComponent(parsedData.dlink)}&ndus=${encodeURIComponent(activeNdus)}`;

    // Prepare Firestore Cache Object
    const videoCache = {
      id: videoId,
      shortUrl: parsedData.shortUrl,
      title: parsedData.title,
      size: parsedData.size,
      thumbnail: parsedData.thumbnail,
      streamUrl: proxyStreamUrl,
      dlink: parsedData.dlink,
      parsedAt: new Date(),
      viewsCount: 0,
      downloadsCount: 0,
      likesCount: 0,
      isFeatured: false
    };

    // Cache to Firestore (or mock DB), only insert if not exists to avoid wiping counts
    const videoRef = db.collection('videos').doc(videoId);
    const doc = await videoRef.get();
    if (!doc.exists) {
      await videoRef.set(videoCache);
    } else {
      // update dlink and streamUrl in case they expired
      await videoRef.update({
        dlink: parsedData.dlink,
        streamUrl: proxyStreamUrl,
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
        dlink: parsedData.dlink
      }
    });
  } catch (error) {
    console.error('[Video API] Parse error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 2. GET /api/video/stream
// Streaming proxy with Range request support to allow seek/buffer
router.get('/stream', async (req, res) => {
  const dlink = req.query.url;
  const ndus = req.query.ndus || DEFAULT_NDUS;

  if (!dlink) {
    return res.status(400).send('Url query parameter is required');
  }

  const clientRange = req.headers.get ? req.headers.get('Range') : req.headers['range'];
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer': 'https://www.terabox.com/',
  };

  if (ndus) {
    headers['Cookie'] = `ndus=${ndus}; lang=en;`;
  }
  if (clientRange) {
    headers['Range'] = clientRange;
  }

  try {
    const response = await axios({
      method: 'get',
      url: dlink,
      headers,
      responseType: 'stream',
      validateStatus: (status) => status >= 200 && status < 300,
      timeout: 30000 // 30s timeout
    });

    // Copy stream headers
    const copyHeaders = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'content-disposition',
    ];

    copyHeaders.forEach((h) => {
      const val = response.headers[h];
      if (val) res.setHeader(h, val);
    });

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

    res.status(response.status);
    response.data.pipe(res);
  } catch (error) {
    console.error('[Video Proxy] Stream error:', error.message);
    if (!res.headersSent) {
      res.status(500).send(`Stream proxy error: ${error.message}`);
    }
  }
});

// 3. POST /api/video/play
// Track video play count & history
router.post('/play', checkAuth(false), async (req, res) => {
  const { videoId } = req.body;
  if (!videoId) return res.status(400).json({ status: 'error', message: 'videoId is required' });

  try {
    const videoRef = db.collection('videos').doc(videoId);
    const videoDoc = await videoRef.get();
    
    if (!videoDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video not found' });
    }

    // Increment views count in video doc
    const currentViews = videoDoc.data().viewsCount || 0;
    await videoRef.update({ viewsCount: currentViews + 1 });

    // If user is logged in (not guest), save/update history
    if (req.user && req.user.uid !== 'guest') {
      const historyId = `${req.user.uid}_${videoId}`;
      const historyRef = db.collection('history').doc(historyId);
      
      await historyRef.set({
        id: historyId,
        uid: req.user.uid,
        videoId,
        watchedAt: new Date(),
        progress: 0,
        duration: 0
      }, { merge: true });

      // Update user statistics
      const userRef = db.collection('users').doc(req.user.uid);
      const userDoc = await userRef.get();
      if (userDoc.exists) {
        const stats = userDoc.data().stats || { streamsCount: 0, downloadsCount: 0 };
        stats.streamsCount += 1;
        await userRef.update({ stats });
      }
    }

    res.json({ status: 'success', message: 'Stream tracked successfully.' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4. POST /api/video/download
// Track video download request
router.post('/download', checkAuth(false), async (req, res) => {
  const { videoId } = req.body;
  if (!videoId) return res.status(400).json({ status: 'error', message: 'videoId is required' });

  try {
    const videoRef = db.collection('videos').doc(videoId);
    const videoDoc = await videoRef.get();
    
    if (!videoDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video not found' });
    }

    // Increment downloads count in video doc
    const currentDownloads = videoDoc.data().downloadsCount || 0;
    await videoRef.update({ downloadsCount: currentDownloads + 1 });

    // Track download record
    const uid = req.user ? req.user.uid : 'guest';
    const downloadId = `dl_${Date.now()}`;
    
    await db.collection('downloads').doc(downloadId).set({
      id: downloadId,
      uid: uid !== 'guest' ? uid : null,
      videoId,
      status: 'completed', // immediately marked as completed for direct downloads
      progress: 100,
      downloadedAt: new Date()
    });

    // Update user statistics if registered
    if (uid !== 'guest') {
      const userRef = db.collection('users').doc(uid);
      const userDoc = await userRef.get();
      if (userDoc.exists) {
        const stats = userDoc.data().stats || { streamsCount: 0, downloadsCount: 0 };
        stats.downloadsCount += 1;
        await userRef.update({ stats });
      }
    }

    res.json({
      status: 'success',
      message: 'Download registered.',
      dlink: videoDoc.data().dlink // returns original dlink for client download
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4b. GET /api/video/downloads
// Get user download history
router.get('/downloads', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users do not have download history.' });
  }

  try {
    const snapshot = await db.collection('downloads').where('uid', '==', uid).get();
    
    if (snapshot.empty) {
      return res.json({ status: 'success', data: [] });
    }

    const downloadItems = [];
    
    for (const doc of snapshot.docs) {
      const dlData = doc.data();
      const videoDoc = await db.collection('videos').doc(dlData.videoId).get();
      if (videoDoc.exists) {
        downloadItems.push({
          id: dlData.id,
          videoId: dlData.videoId,
          status: dlData.status || 'completed',
          progress: dlData.progress || 100,
          downloadedAt: dlData.downloadedAt,
          title: videoDoc.data().title,
          size: videoDoc.data().size,
          thumbnail: videoDoc.data().thumbnail,
        });
      }
    }

    // Sort by downloaded date descending
    downloadItems.sort((a, b) => {
      const dateA = a.downloadedAt?._seconds || new Date(a.downloadedAt).getTime();
      const dateB = b.downloadedAt?._seconds || new Date(b.downloadedAt).getTime();
      return dateB - dateA;
    });

    res.json({
      status: 'success',
      data: downloadItems
    });
  } catch (error) {
    console.error('[Video API] Downloads history error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4c. DELETE /api/video/downloads/:id
// Delete a specific download history record
router.delete('/downloads/:id', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;
  const { id } = req.params;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users do not have download history.' });
  }

  try {
    const docRef = db.collection('downloads').doc(id);
    const doc = await docRef.get();
    
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Download record not found.' });
    }

    if (doc.data().uid !== uid) {
      return res.status(403).json({ status: 'error', message: 'Unauthorized.' });
    }

    await docRef.delete();
    res.json({ status: 'success', message: 'Download record removed.' });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});


// 5. GET /api/video/details
// Fetch cached video info from the system
router.get('/details', checkAuth(false), async (req, res) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ status: 'error', message: 'id is required' });

  try {
    const doc = await db.collection('videos').doc(id).get();
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video details not found' });
    }

    res.json({ status: 'success', data: doc.data() });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 6. GET /api/video/search
// Search public cached videos
router.get('/search', checkAuth(false), async (req, res) => {
  const { query, order } = req.query;
  try {
    const snapshot = await db.collection('videos').get();
    let list = [];
    snapshot.forEach(doc => {
      list.push(doc.data());
    });

    // filter by title query
    if (query && query.trim()) {
      const q = query.toLowerCase().trim();
      list = list.filter(v => (v.title || '').toLowerCase().includes(q));
    }

    // sort ordering
    if (order === 'viewsCount') {
      list.sort((a, b) => (b.viewsCount || 0) - (a.viewsCount || 0));
    } else if (order === 'parsedAt') {
      list.sort((a, b) => {
        const tA = a.parsedAt?._seconds || new Date(a.parsedAt).getTime();
        const tB = b.parsedAt?._seconds || new Date(b.parsedAt).getTime();
        return tB - tA;
      });
    }

    res.json({ status: 'success', data: list });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

module.exports = router;
