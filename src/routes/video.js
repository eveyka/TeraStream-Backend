const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { parseTeraBoxLink, buildProxyStreamUrl, decryptStreamToken, buildThumbnailUrl } = require('../utils/terabox');
const { generateMasterPlaylist, fetchAndRewritePlaylist } = require('../utils/hls');
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { selectActiveCookie, getSystemNdusCookie, getActiveCookies } = require('./admin');

// Persistent connection agents with Keep-Alive enabled
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 100,
  maxFreeSockets: 10,
  timeout: 60000,
  keepAliveMsecs: 5000
});

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 100,
  maxFreeSockets: 10,
  timeout: 60000,
  keepAliveMsecs: 5000
});

// Default system cookie — no hardcoded fallback
const DEFAULT_NDUS = '';

/**
 * Helper to compute unique ID for a video shortUrl or fs_id
 */
function getVideoId(fs_id, shortUrl) {
  const uniqueKey = fs_id ? String(fs_id) : shortUrl;
  return crypto.createHash('md5').update(uniqueKey).digest('hex');
}

// Helper to get request protocol, respecting proxy forwarding headers
function getProtocol(req) {
  return req.headers['x-forwarded-proto'] || req.protocol || 'https';
}

const parseCache = new Map();
// In-memory thumbnail URL cache: videoId -> { url, expiry }
const thumbCache = new Map();

// Periodic cleanup of expired cache entries (every 10 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of parseCache.entries()) {
    if (now > val.expiry) parseCache.delete(key);
  }
  for (const [key, val] of thumbCache.entries()) {
    if (now > val.expiry) thumbCache.delete(key);
  }
}, 10 * 60 * 1000);

/**
 * Resolves a TeraBox link using a rotation pool of active cookies.
 * Automatically tracks consecutive failures and auto-expires cookies after 5 fails.
 */
async function parseWithCookieRotation(url, reqCookie = null) {
  const cacheKey = `${url}_${reqCookie || ''}`;
  const cached = parseCache.get(cacheKey);
  if (cached && Date.now() < cached.expiry) {
    console.log(`[Cache] Returning in-memory cached resolved data for key: ${cacheKey}`);
    return cached.data;
  }

  // If the request explicitly provides a custom cookie (e.g. user overrides via headers/body)
  if (reqCookie) {
    console.log(`[Cookies] Parsing with request-provided custom cookie`);
    const parsedData = await parseTeraBoxLink(url, reqCookie);
    const result = { parsedData, activeCookie: reqCookie };
    parseCache.set(cacheKey, { data: result, expiry: Date.now() + 2 * 60 * 60 * 1000 }); // 2 hours cache
    return result;
  }

  const activeCookies = await getActiveCookies();
  if (activeCookies.length === 0) {
    console.warn("[Cookies] No active cookies found in Firestore. Attempting parsing without cookie...");
    const parsedData = await parseTeraBoxLink(url, '');
    const result = { parsedData, activeCookie: '' };
    parseCache.set(cacheKey, { data: result, expiry: Date.now() + 2 * 60 * 60 * 1000 });
    return result;
  }

  let lastError = null;
  for (const cookieObj of activeCookies) {
    try {
      console.log(`[Cookies] Attempting with cookie: ${cookieObj.name} (id: ${cookieObj.id}, current fails: ${cookieObj.failCount})`);
      const parsedData = await parseTeraBoxLink(url, cookieObj.value);

      // Reset failCount on success (run asynchronously in background)
      if (cookieObj.failCount > 0) {
        db.collection('cookies').doc(cookieObj.id).update({ failCount: 0 }).catch(e => {
          console.error(`[Cookies] Failed to reset failCount for ${cookieObj.name}:`, e.message);
        });
      }
      const result = { parsedData, activeCookie: cookieObj.value };
      parseCache.set(cacheKey, { data: result, expiry: Date.now() + 2 * 60 * 60 * 1000 });
      return result;
    } catch (err) {
      console.error(`[Cookies] Cookie "${cookieObj.name}" failed: ${err.message}`);
      lastError = err;

      // Increment failCount in Firestore (run asynchronously in background)
      const newFailCount = (cookieObj.failCount || 0) + 1;
      const updates = {
        failCount: newFailCount,
        updatedAt: new Date()
      };
      if (newFailCount >= 5) {
        updates.status = 'expired';
        console.log(`[Cookies] Cookie "${cookieObj.name}" reached 5 failures. Moving to expired.`);
      }
      db.collection('cookies').doc(cookieObj.id).update(updates).catch(e => {
        console.error(`[Cookies] Failed to update failCount for ${cookieObj.name}:`, e.message);
      });
    }
  }

  throw lastError || new Error("All active cookies failed to resolve the TeraBox link.");
}

// 1. POST /api/video/parse
// Parses a TeraBox share link
router.post('/parse', checkAuth(false), async (req, res) => {
  const { url, ndus: userNdus } = req.body;
  
  if (!url) {
    return res.status(400).json({ status: 'error', message: 'Share URL is required.' });
  }

  const customCookie = userNdus || req.headers['x-terabox-cookie'] || null;

  try {
    const { parsedData, activeCookie } = await parseWithCookieRotation(url, customCookie);
    const videoId = getVideoId(parsedData.fs_id, parsedData.shortUrl);

    // Build the secure streaming proxy URL (with token and filename)
    const host = req.get('host');
    const protocol = getProtocol(req);
    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, parsedData.dlink, activeCookie, parsedData.title);
    const hlsMasterUrl = `${protocol}://${host}/api/video/hls/master/${videoId}`;

    const permanentThumbnailUrl = buildThumbnailUrl(protocol, host, videoId);

    // Prepare Firestore Cache Object (only store non-expiring metadata and Raw URL)
    const videoCache = {
      id: videoId,
      shortUrl: parsedData.shortUrl,
      rawUrl: url,
      fs_id: parsedData.fs_id || "",
      title: parsedData.title,
      size: parsedData.size,
      thumbnail: permanentThumbnailUrl,
      parsedAt: new Date(),
      viewsCount: 0,
      downloadsCount: 0,
      likesCount: 0,
      isFeatured: false
    };

    // Cache to Firestore, only insert if not exists to avoid wiping counts
    const videoRef = db.collection('videos').doc(videoId);
    const doc = await videoRef.get();
    if (!doc.exists) {
      await videoRef.set(videoCache);
    } else {
      // update non-expiring metadata
      await videoRef.update({
        rawUrl: url,
        thumbnail: permanentThumbnailUrl,
        parsedAt: new Date()
      });
    }

    res.json({
      status: 'success',
      data: {
        id: videoId,
        shortUrl: parsedData.shortUrl,
        rawUrl: url,
        title: parsedData.title,
        size: parsedData.size,
        thumbnail: buildThumbnailUrl(protocol, host, videoId),
        streamUrl: proxyStreamUrl,
        hlsMasterUrl: hlsMasterUrl,
        dlink: parsedData.dlink
      }
    });
  } catch (error) {
    console.error('[Video API] Parse error:', error.message);
    // Give user-friendly error messages
    let userMsg = error.message;
    let statusCode = 500;
    
    // True session/cookie expiry errors (cookie is genuinely invalid or expired)
    const isSessionExpired = 
      error.message.includes('Session expired') || 
      error.message.includes('Re-authenticate') ||
      error.message.includes('errno -9') ||
      error.message.includes('errno -6') ||
      error.message.includes('(code -9)') ||
      error.message.includes('(code -6)');

    // IP block / verification required by TeraBox (not a cookie issue)
    const isIpBlocked =
      error.message.includes('need verify') ||
      error.message.includes('4000020') ||
      error.message.includes('400141') ||
      error.message.includes('400310') ||
      error.message.includes('460020') ||
      error.message.includes('upstream_empty');

    // Download link not resolvable (may be temporary)
    const isDlinkMissing =
      error.message.includes('dlink') ||
      error.message.includes('Direct download link');

    if (isSessionExpired) {
      userMsg = 'TeraBox session expired. Please update your cookie in Settings.';
      statusCode = 403;
    } else if (isIpBlocked) {
      userMsg = 'TeraBox is blocking this server. Please try again in a moment or use a different share link.';
      statusCode = 503;
    } else if (isDlinkMissing) {
      userMsg = 'Could not resolve download link for this video. Please try again or use a different link.';
      statusCode = 503;
    } else if (error.message.includes('Invalid') || error.message.includes('broken')) {
      userMsg = 'Invalid TeraBox link. Please check the URL and try again.';
      statusCode = 400;
    } else if (error.message.includes('deleted') || error.message.includes('expired')) {
      userMsg = 'This share link has been deleted or has expired. Try a different link.';
      statusCode = 410;
    } else if (error.message.includes('No files')) {
      userMsg = 'No video files found in this share link.';
      statusCode = 404;
    } else if (error.message.includes('timeout') || error.message.includes('ECONNRESET') || error.message.includes('ENOTFOUND')) {
      userMsg = 'Could not reach TeraBox servers. Please try again in a moment.';
      statusCode = 503;
    }
    res.status(statusCode).json({ status: 'error', message: userMsg });
  }
});

// 1b. GET /api/video/thumbnail/:id
// Returns a fast redirect to a cached TeraBox thumbnail URL.
// Uses 2-tier cache: in-memory (fast) -> Firestore (persistent) -> re-parse (slow, only when stale)
const THUMB_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

router.get('/thumbnail/:id', checkAuth(false), async (req, res) => {
  const { id } = req.params;
  try {
    const now = Date.now();

    // --- Tier 1: In-memory cache ---
    const memCached = thumbCache.get(id);
    if (memCached && now < memCached.expiry) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Thumb-Cache', 'memory');
      return res.redirect(302, memCached.url);
    }

    // --- Tier 2: Firestore cached thumbnail URL ---
    const docRef = db.collection('videos').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).send('Video not found');
    }
    const videoData = doc.data();

    if (videoData.thumbnailUrl && videoData.thumbnailCachedAt) {
      const cachedAt = videoData.thumbnailCachedAt._seconds
        ? videoData.thumbnailCachedAt._seconds * 1000
        : new Date(videoData.thumbnailCachedAt).getTime();
      if (now - cachedAt < THUMB_CACHE_TTL_MS) {
        // Store in memory cache for next hits
        thumbCache.set(id, { url: videoData.thumbnailUrl, expiry: now + THUMB_CACHE_TTL_MS });
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.setHeader('X-Thumb-Cache', 'firestore');
        return res.redirect(302, videoData.thumbnailUrl);
      }
    }

    // --- Tier 3: Full re-parse (slow) — only runs when both caches are stale ---
    if (videoData.rawUrl || videoData.shortUrl) {
      try {
        const customCookie = req.headers['x-terabox-cookie'] || null;
        const { parsedData: freshParsed } = await parseWithCookieRotation(
          videoData.rawUrl || videoData.shortUrl, customCookie
        );
        if (freshParsed && freshParsed.thumbnail) {
          const freshUrl = freshParsed.thumbnail;
          // Persist to Firestore so next cold hit is fast
          docRef.update({ thumbnailUrl: freshUrl, thumbnailCachedAt: new Date() }).catch(() => {});
          // Store in memory cache
          thumbCache.set(id, { url: freshUrl, expiry: now + THUMB_CACHE_TTL_MS });
          res.setHeader('Cache-Control', 'public, max-age=3600');
          res.setHeader('X-Thumb-Cache', 'fresh');
          return res.redirect(302, freshUrl);
        }
      } catch (err) {
        console.warn(`[Thumbnail API] Re-parse failed for ${id}:`, err.message);
      }
    }

    // Default fallback
    return res.redirect(302, 'https://picsum.photos/300/180');
  } catch (error) {
    console.error('[Thumbnail API] Error:', error.message);
    res.status(500).send('Internal Server Error');
  }
});

// 2. GET /api/video/stream
// Streaming proxy with Range request support to allow seek/buffer
router.get('/stream', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization, X-Terabox-Cookie');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  let dlink = req.query.url;
  const systemNdus = await getSystemNdusCookie();
  let ndus = req.query.ndus || systemNdus || '';

  if (req.query.token) {
    try {
      const decrypted = decryptStreamToken(req.query.token);
      const parsed = JSON.parse(decrypted);
      dlink = parsed.dlink;
      ndus = parsed.ndus || ndus;
    } catch (err) {
      console.error('[Video Proxy] Token decryption failed:', err.message);
      return res.status(400).send('Invalid or expired stream token');
    }
  }

  if (!dlink) {
    return res.status(400).send('Url or token query parameter is required');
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
    let currentProxyReq = null;

    const startProxy = (targetUrl, redirectCount = 0) => {
      if (redirectCount > 5) {
        console.error('[Video Proxy] Too many redirects');
        if (!res.headersSent) {
          res.status(508).send('Stream proxy error: Too many redirects');
        }
        return;
      }

      const parsedUrl = new URL(targetUrl);
      const isHttps = parsedUrl.protocol === 'https:';
      const requestLib = isHttps ? https : http;
      const activeAgent = isHttps ? httpsAgent : httpAgent;

      currentProxyReq = requestLib.request(targetUrl, {
        method: 'GET',
        headers,
        agent: activeAgent,
        timeout: 30000
      }, (proxyRes) => {
        // Handle redirect internally to avoid exposing foreign locations to CORS-restricted client fetches
        if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
          let nextUrl = proxyRes.headers.location;
          if (!nextUrl.startsWith('http')) {
            nextUrl = new URL(nextUrl, targetUrl).href;
          }
          console.log(`[Video Proxy] Redirect ${redirectCount + 1} to: ${nextUrl}`);
          currentProxyReq.destroy();
          return startProxy(nextUrl, redirectCount + 1);
        }

        const fileName = req.query.file_name || 'video.mp4';
        const isDownload = req.query.download === 'true';

        // Set response headers and status code
        const outgoingHeaders = {
          'content-type': isDownload ? 'application/octet-stream' : (proxyRes.headers['content-type'] || 'video/mp4'),
          'content-length': proxyRes.headers['content-length'],
          'content-range': proxyRes.headers['content-range'],
          'accept-ranges': proxyRes.headers['accept-ranges'] || 'bytes',
          'content-disposition': isDownload 
            ? `attachment; filename="${encodeURIComponent(fileName)}"` 
            : (proxyRes.headers['content-disposition'] || 'inline'),
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Range, Content-Type, Authorization, X-Terabox-Cookie',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
        };

        // Filter out undefined headers to avoid ERR_HTTP_INVALID_HEADER_VALUE
        Object.keys(outgoingHeaders).forEach(key => {
          if (outgoingHeaders[key] === undefined) {
            delete outgoingHeaders[key];
          }
        });

        res.writeHead(proxyRes.statusCode, outgoingHeaders);
        proxyRes.pipe(res);
      });

      currentProxyReq.on('error', (error) => {
        console.error('[Video Proxy] Stream error:', error.message);
        if (!res.headersSent) {
          res.status(500).send(`Stream proxy error: ${error.message}`);
        }
      });

      // Setup client abort connection cleanup once
      if (redirectCount === 0) {
        req.on('close', () => {
          if (currentProxyReq) {
            currentProxyReq.destroy();
          }
        });
      }

      currentProxyReq.end();
    };

    startProxy(dlink);
  } catch (error) {
    console.error('[Video Proxy] Setup error:', error.message);
    if (!res.headersSent) {
      res.status(500).send(`Stream proxy setup error: ${error.message}`);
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

    const videoData = videoDoc.data();
    const customCookie = req.headers['x-terabox-cookie'] || null;
    let freshDlink = "";

    try {
      const { parsedData } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, customCookie);
      freshDlink = parsedData.dlink;
    } catch (err) {
      console.warn(`[Download API] Failed to resolve fresh dlink on-the-fly:`, err.message);
    }

    res.json({
      status: 'success',
      message: 'Download registered.',
      dlink: freshDlink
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

    const host = req.get('host');
    const protocol = getProtocol(req);

    // Resolve video details for each download record concurrently
    const promises = snapshot.docs.map(async (doc) => {
      const dlData = doc.data();
      if (!dlData.videoId) return null;
      const videoDoc = await db.collection('videos').doc(dlData.videoId).get();
      if (videoDoc.exists) {
        return {
          id: dlData.id,
          videoId: dlData.videoId,
          status: dlData.status || 'completed',
          progress: dlData.progress || 100,
          downloadedAt: dlData.downloadedAt,
          title: videoDoc.data().title,
          size: videoDoc.data().size,
          thumbnail: buildThumbnailUrl(protocol, host, dlData.videoId),
        };
      }
      return null;
    });

    const resolvedDownloads = await Promise.all(promises);
    const downloadItems = resolvedDownloads.filter(item => item !== null);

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
// Fetch cached video info from the system (re-resolves link if older than 4 hours)
router.get('/details', checkAuth(false), async (req, res) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ status: 'error', message: 'id is required' });

  try {
    const docRef = db.collection('videos').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video details not found' });
    }

    const videoData = doc.data();

    // Always resolve a fresh link dynamically on-the-fly from the Raw URL
    const customCookie = req.headers['x-terabox-cookie'] || null;
    const { parsedData: freshParsed, activeCookie } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, customCookie);
    
    const host = req.get('host');
    const protocol = getProtocol(req);
    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, freshParsed.dlink, activeCookie, freshParsed.title);
    const hlsMasterUrl = `${protocol}://${host}/api/video/hls/master/${id}`;

    // Note: We do NOT save/update the resolved play fields in the database!

    // Return the dynamically populated video data
    const runtimeVideoData = {
      ...videoData,
      thumbnail: buildThumbnailUrl(protocol, host, id),
      streamUrl: proxyStreamUrl,
      hlsMasterUrl: hlsMasterUrl,
      dlink: freshParsed.dlink,
      activeCookie: activeCookie,
      uk: freshParsed.uk || "",
      shareid: freshParsed.shareid || "",
      sign: freshParsed.sign || "",
      timestamp: freshParsed.timestamp || ""
    };

    res.json({ status: 'success', data: runtimeVideoData });
  } catch (error) {
    console.error('[Details API] Play resolution error:', error.message);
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

    // Only return videos that have been played at least once
    list = list.filter(v => (v.viewsCount || 0) > 0);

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

    // Dynamically rebuild streamUrl in search lists to reflect the active Worker configuration
    const host = req.get('host');
    const protocol = getProtocol(req);
    const systemNdus = await selectActiveCookie(req.user);
    const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || '';
    const nowMs = Date.now();
    list = list.map(v => {
      // Use direct cached TeraBox thumbnail URL when fresh (< 2h) to skip the proxy hop
      let thumbUrl = buildThumbnailUrl(protocol, host, v.id);
      if (v.thumbnailUrl && v.thumbnailCachedAt) {
        const cachedAt = v.thumbnailCachedAt._seconds
          ? v.thumbnailCachedAt._seconds * 1000
          : new Date(v.thumbnailCachedAt).getTime();
        if (nowMs - cachedAt < THUMB_CACHE_TTL_MS) {
          thumbUrl = v.thumbnailUrl;
        }
      }
      return {
        ...v,
        thumbnail: thumbUrl,
        streamUrl: buildProxyStreamUrl(protocol, host, v.dlink, activeNdus, v.title)
      };
    });

    res.json({ status: 'success', data: list });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// HLS Master Playlist Route
router.get('/hls/master/:id', checkAuth(false), async (req, res) => {
  const { id } = req.params;
  try {
    const videoRef = db.collection('videos').doc(id);
    const videoDoc = await videoRef.get();
    if (!videoDoc.exists) {
      return res.status(404).send('#EXTM3U\n#ERROR: Video not found');
    }

    const host = req.get('host');
    const protocol = getProtocol(req);
    const masterPlaylist = generateMasterPlaylist(protocol, host, id);

    res.setHeader('Content-Type', 'application/x-mpegURL');
    res.setHeader('Cache-Control', 'public, max-age=600'); // Cache master playlist for 10 min
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(masterPlaylist);
  } catch (error) {
    console.error('[HLS Master] Error:', error.message);
    res.status(500).send(`#EXTM3U\n#ERROR: ${error.message}`);
  }
});

// HLS Quality-Specific Sub-Playlist Route
router.get('/hls/playlist', checkAuth(false), async (req, res) => {
  const { id, quality } = req.query;
  if (!id || !quality) {
    return res.status(400).send('#EXTM3U\n#ERROR: Missing id or quality parameter');
  }

  try {
    const videoRef = db.collection('videos').doc(id);
    const videoDoc = await videoRef.get();
    if (!videoDoc.exists) {
      return res.status(404).send('#EXTM3U\n#ERROR: Video details not found');
    }

    const videoData = videoDoc.data();
    const systemNdus = await selectActiveCookie(req.user);
    const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || DEFAULT_NDUS || '';

    // Dynamically resolve fresh streaming parameters on the fly
    const { parsedData: freshParsed, activeCookie } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, activeNdus);

    const host = req.get('host');
    const protocol = getProtocol(req);

    const rewrittenPlaylist = await fetchAndRewritePlaylist(freshParsed, quality, activeCookie, protocol, host);

    res.setHeader('Content-Type', 'application/x-mpegURL');
    res.setHeader('Cache-Control', 'public, max-age=300'); // Cache sub-playlists for 5 min
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(rewrittenPlaylist);
  } catch (error) {
    console.error(`[HLS Playlist] Error fetching quality ${quality}:`, error.message);
    // If signature has expired or fetching failed, redirect the player to the progressive fallback stream
    console.warn(`[HLS Playlist] Redirecting to progressive fallback for video ${id}`);
    
    try {
      const docRef = db.collection('videos').doc(id);
      const videoDoc = await docRef.get();
      if (videoDoc.exists) {
        const videoData = videoDoc.data();
        
        const systemNdus = await selectActiveCookie(req.user);
        const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || '';
        
        // Dynamically resolve fallback stream URL on-the-fly
        const { parsedData: freshParsed, activeCookie } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, activeNdus);

        const host = req.get('host');
        const protocol = getProtocol(req);
        const fallbackUrl = buildProxyStreamUrl(protocol, host, freshParsed.dlink, activeCookie, freshParsed.title);
        
        return res.redirect(302, fallbackUrl);
      } else {
        res.status(404).send('#EXTM3U\n#ERROR: Video details not found in database');
      }
    } catch (_) {
      res.status(500).send(`#EXTM3U\n#ERROR: ${error.message}`);
    }
  }
});

router.parseWithCookieRotation = parseWithCookieRotation;

module.exports = router;
