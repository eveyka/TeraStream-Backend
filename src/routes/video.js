const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { parseTeraBoxLink, buildProxyStreamUrl, decryptStreamToken, buildThumbnailUrl, encryptStreamToken } = require('../utils/terabox');
const { generateMasterPlaylist, fetchAndRewritePlaylist } = require('../utils/hls');
const { selectWorkerUrl } = require('../utils/workerPool');
const { db, admin } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { incrementStat } = require('../utils/stats');
const { selectActiveCookie, getSystemNdusCookie, getActiveCookies, selectCookieForUser, getCookiesByTier, clearCookieCache } = require('./admin');
const { fileExistsInR2, uploadFromUrlToR2, getFileStreamFromR2, getR2PublicUrl } = require('../utils/r2');
const { checkLimit, incrementLimit } = require('../utils/limits');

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

// Configure global Axios Keep-Alive defaults
axios.defaults.httpsAgent = httpsAgent;
axios.defaults.httpAgent = httpAgent;

/**
 * Resolves the final direct CDN URL by calling the Cloudflare Worker in geturl mode.
 */
async function resolveDirectCdnUrl(dlink, ndus, workerUrl) {
  if (!dlink || !workerUrl) return '';
  try {
    const tokenPayload = JSON.stringify({ dlink, ndus });
    const token = encryptStreamToken(tokenPayload);
    const geturlUrl = `${workerUrl.replace(/\/$/, '')}?mode=geturl&token=${encodeURIComponent(token)}`;
    
    // Call the worker with a 8s timeout
    const res = await axios.get(geturlUrl, {
      timeout: 8000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'X-Signature': process.env.STREAM_SECRET_KEY || 'default_secret_key_change_me_!'
      }
    });
    
    if (res.data && !res.data.error && res.data.finalUrl) {
      console.log(`[DirectCDN] Successfully resolved direct CDN URL via worker.`);
      return res.data.finalUrl;
    }
  } catch (err) {
    console.warn(`[DirectCDN] Failed to resolve final CDN URL:`, err.message);
  }
  return '';
}

// Default system cookie — no hardcoded fallback
const DEFAULT_NDUS = '';

// In-memory cache to save Firestore reads on expensive compilation queries
const memoryCache = {
  trending: {
    data: null,
    timestamp: 0,
    ttl: 30 * 60 * 1000 // Increased to 30 minutes TTL
  },
  forYou: {
    data: null,
    timestamp: 0,
    ttl: 15 * 60 * 1000 // Increased to 15 minutes TTL
  },
  searchBase: {
    data: null,
    timestamp: 0,
    ttl: 10 * 60 * 1000 // Increased to 10 minutes TTL
  },
  latestBase: {
    data: null, // holds { list, nextLastKey }
    timestamp: 0,
    ttl: 10 * 60 * 1000 // Increased to 10 minutes TTL
  },
  popularBase: {
    data: null, // holds { list, nextLastKey }
    timestamp: 0,
    ttl: 60 * 60 * 1000 // Increased to 60 minutes TTL
  },
  details: new Map() // In-memory cache for video document details
};

/**
 * Helper to compute unique ID for a video shortUrl or fs_id
 */
function getVideoId(fs_id, shortUrl) {
  const uniqueKey = fs_id ? String(fs_id) : shortUrl;
  return crypto.createHash('md5').update(uniqueKey).digest('hex');
}

/**
 * Robust date/timestamp parser to get milliseconds since epoch.
 * Handles Firestore Timestamp objects, JS Date objects, and ISO date strings.
 */
function getParsedAtMs(parsedAt) {
  if (!parsedAt) return 0;
  if (typeof parsedAt.toDate === 'function') return parsedAt.toDate().getTime();
  if (parsedAt._seconds) return parsedAt._seconds * 1000;
  if (parsedAt instanceof Date) return parsedAt.getTime();
  const parsed = new Date(parsedAt);
  return isNaN(parsed.getTime()) ? 0 : parsed.getTime();
}

// Helper to get request protocol, respecting proxy forwarding headers
function getProtocol(req) {
  return req.headers['x-forwarded-proto'] || req.protocol || 'https';
}

/**
 * Helper to get the correct Referer header based on the target URL domain.
 */
function getRefererForUrl(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    const hostname = parsed.hostname;
    if (hostname.includes('1024tera.com')) {
      return 'https://www.1024tera.com/';
    }
    if (hostname.includes('momotera.com')) {
      return 'https://www.momotera.com/';
    }
    if (hostname.includes('teraboxapp.com')) {
      return 'https://www.teraboxapp.com/';
    }
    if (hostname.includes('terabox.com')) {
      return 'https://www.terabox.com/';
    }
    return 'https://www.terabox.com/';
  } catch (e) {
    return 'https://www.terabox.com/';
  }
}

/**
 * Record a stream/cookie failure in Firestore
 */
async function recordCookieFailure(ndusValue) {
  if (!ndusValue) return;
  try {
    const querySnapshot = await db.collection('cookies').where('value', '==', ndusValue).get();
    if (querySnapshot.empty) {
      console.warn(`[Cookies] No cookie matching value "${ndusValue}" found to record failure.`);
      return;
    }
    for (const doc of querySnapshot.docs) {
      const cookieObj = doc.data();
      if (cookieObj.status !== 'active') continue;

      const freshFailCount = cookieObj.failCount || 0;
      const newFailCount = freshFailCount + 1;
      const updates = {
        unsuccessCount: admin.firestore.FieldValue.increment(1),
        failCount: newFailCount,
        updatedAt: new Date()
      };
      if (newFailCount >= 10) {
        updates.status = 'expired';
        console.log(`[Cookies] Cookie "${cookieObj.name || doc.id}" reached 10 continuous failures during stream. Expiring...`);
      }
      await doc.ref.update(updates);
      clearCookieCache();
      console.log(`[Cookies] Incremented failure count for cookie "${cookieObj.name || doc.id}" to ${newFailCount}`);
    }
  } catch (err) {
    console.error(`[Cookies] Failed to record failure for cookie value:`, err.message);
  }
}

/**
 * Resolves a TeraBox link using a tiered rotation pool of active cookies.
 *
 * Tier logic (no speed impact on happy path):
 *   Premium user → Premium cookies first → Normal cookies fallback
 *   Normal  user → Normal  cookies first → Premium cookies fallback
 *
 * Automatically tracks failures and auto-expires cookies after 10 fails.
 */
async function parseWithCookieRotation(url, reqCookie = null, user = null, options = {}) {
  // If the request explicitly provides a custom cookie (e.g. user overrides via headers/body)
  if (reqCookie) {
    console.log(`[Cookies] Parsing with request-provided custom cookie`);
    const parsedData = await parseTeraBoxLink(url, reqCookie, options);
    return { parsedData, activeCookie: reqCookie };
  }

  const allCookies = await getActiveCookies();
  const activeCookies = allCookies
    .filter(c => c.status === 'active')
    .sort((a, b) => {
      const timeA = a.updatedAt?._seconds ? a.updatedAt._seconds * 1000 : new Date(a.updatedAt || 0).getTime();
      const timeB = b.updatedAt?._seconds ? b.updatedAt._seconds * 1000 : new Date(b.updatedAt || 0).getTime();
      return timeA - timeB;
    });

  if (activeCookies.length === 0) {
    console.warn("[Cookies] No active cookies found in Firestore. Attempting parsing without cookie...");
    const parsedData = await parseTeraBoxLink(url, '', options);
    return { parsedData, activeCookie: '' };
  }

  // ── Determine tiered pools based on user type ──────────────────────────────
  const isPremium = user?.plan === 'premium' || user?.role === 'premium' || user?.role === 'admin';
  const primaryTier  = isPremium ? 'premium' : 'normal';
  const fallbackTier = isPremium ? 'normal'  : 'premium';

  const primaryPool  = activeCookies.filter(c => (c.tier || c.cookieType || 'normal') === primaryTier);
  const fallbackPool = activeCookies.filter(c => (c.tier || c.cookieType || 'normal') === fallbackTier);

  // Pick exactly one cookie using rotation logic (least recently used in its tier):
  // 1. First choice: primary pool
  // 2. Second choice: fallback pool
  // 3. Fallback: first active cookie
  let selectedCookie = null;
  let selectedPoolLabel = "";

  if (primaryPool.length > 0) {
    selectedCookie = primaryPool[0];
    selectedPoolLabel = `${primaryTier} (primary)`;
  } else if (fallbackPool.length > 0) {
    selectedCookie = fallbackPool[0];
    selectedPoolLabel = `${fallbackTier} (fallback)`;
  } else {
    selectedCookie = activeCookies[0];
    selectedPoolLabel = "all (no-tier)";
  }

  console.log(`[Cookies] Selected ${selectedPoolLabel} cookie: "${selectedCookie.name}" (fails: ${selectedCookie.failCount || 0})`);

  try {
    const parsedData = await parseTeraBoxLink(url, selectedCookie.value, options);

    // Success — reset failCount, increment counters
    const updates = {
      requestCount: admin.firestore.FieldValue.increment(1),
      successCount: admin.firestore.FieldValue.increment(1),
      failCount: 0,
      updatedAt: new Date()
    };
    
    db.collection('cookies').doc(selectedCookie.id).update(updates).then(() => {
      clearCookieCache();
    }).catch(e => {
      console.error(`[Cookies] Failed to update success stats for ${selectedCookie.name}:`, e.message);
    });

    return { parsedData, activeCookie: selectedCookie.value };
  } catch (err) {
    console.error(`[Cookies] Cookie "${selectedCookie.name}" failed: ${err.message}`);

    // Update failure stats on Firestore
    let freshFailCount = 0;
    try {
      const freshDoc = await db.collection('cookies').doc(selectedCookie.id).get();
      if (freshDoc.exists) {
        freshFailCount = freshDoc.data().failCount || 0;
      }
    } catch (readErr) {
      console.error(`[Cookies] Failed to read fresh failCount for ${selectedCookie.name}:`, readErr.message);
      freshFailCount = selectedCookie.failCount || 0;
    }

    const newFailCount = freshFailCount + 1;
    const updates = {
      requestCount: admin.firestore.FieldValue.increment(1),
      unsuccessCount: admin.firestore.FieldValue.increment(1),
      failCount: newFailCount,
      updatedAt: new Date()
    };
    
    if (newFailCount >= 10) {
      updates.status = 'expired';
      console.log(`[Cookies] Cookie "${selectedCookie.name}" reached 10 continuous failures. Moving to expired.`);
    }
    
    db.collection('cookies').doc(selectedCookie.id).update(updates).then(() => {
      clearCookieCache();
    }).catch(e => {
      console.error(`[Cookies] Failed to update fail stats for ${selectedCookie.name}:`, e.message);
    });

    throw err; // Fail immediately to prevent cascading other cookies in the pool
  }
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
    const workerUrl = selectWorkerUrl();
    const { parsedData, activeCookie } = await parseWithCookieRotation(url, customCookie, req.user, { isPaste: true, workerUrl });
    const videoId = getVideoId(parsedData.fs_id, parsedData.shortUrl);

    // Limit check
    const limitCheck = await checkLimit(req.user, videoId, req.ip);
    if (!limitCheck.allowed) {
      return res.status(403).json({ status: 'error', message: limitCheck.message });
    }

    // Build the secure streaming proxy URL (with token and filename)
    const host = req.get('host');
    const protocol = getProtocol(req);
    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, parsedData.dlink, activeCookie, parsedData.title, videoId, url, workerUrl);
    const hlsMasterUrl = `${protocol}://${host}/api/video/hls/master/${videoId}`;

    // Blockingly resolve direct CDN URL to ensure the client gets maximum speed playback immediately
    let directCdnUrl = '';
    if (parsedData.dlink) {
      console.log(`[Parse API] ⚡ Blockingly resolving direct CDN URL for video ${videoId}...`);
      directCdnUrl = await resolveDirectCdnUrl(parsedData.dlink, activeCookie, workerUrl);
      if (directCdnUrl) {
        await db.collection('videos').doc(videoId).set({
          directCdnUrl: directCdnUrl,
          directCdnUrlCachedAt: new Date()
        }, { merge: true }).catch(e => console.error('[Parse API] Failed to save direct CDN URL:', e.message));
      }
    }

    // Upload thumbnail immediately to Cloudflare R2
    const r2Key = `thumbnails/${videoId}.jpg`;
    let finalThumbnailUrl = buildThumbnailUrl(protocol, host, videoId);
    
    if (parsedData.thumbnail) {
      console.log(`[Parse API] Uploading thumbnail to R2 for video ${videoId}...`);
      const success = await uploadFromUrlToR2(parsedData.thumbnail, r2Key);
      if (success) {
        finalThumbnailUrl = getR2PublicUrl(r2Key);
        console.log(`[Parse API] Thumbnail uploaded successfully. R2 URL: ${finalThumbnailUrl}`);
      }
    }

    let downloadLink = "";
    if (parsedData.dlink) {
      const tokenPayload = JSON.stringify({ dlink: parsedData.dlink, ndus: activeCookie });
      const token = encryptStreamToken(tokenPayload);
      const cleanTitle = (parsedData.title || 'video.mp4')
        .replace(/[^\w\s\-\.]/g, '')
        .replace(/\s+/g, '-');
      const fileName = encodeURIComponent(cleanTitle);
      downloadLink = `${protocol}://${host}/api/video/stream?token=${encodeURIComponent(token)}&file_name=${fileName}&download=true`;
    }

    res.json({
      status: 'success',
      data: {
        id: videoId,
        shortUrl: parsedData.shortUrl,
        rawUrl: url,
        fs_id: parsedData.fs_id || "",
        title: parsedData.title,
        size: parsedData.size,
        thumbnail: finalThumbnailUrl,
        // streamUrl = worker proxy (global, always works)
        // directCdnUrl = fast-path RAW CDN (may be region-locked, frontend tries first)
        streamUrl: proxyStreamUrl,
        hlsMasterUrl: hlsMasterUrl,
        dlink: parsedData.dlink || downloadLink,
        directCdnUrl: directCdnUrl,
        activeCookie: activeCookie,
        sign: parsedData.sign || "",
        shareid: parsedData.shareid || "",
        uk: parsedData.uk || "",
        timestamp: parsedData.timestamp || ""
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
// Serves thumbnails directly from Cloudflare R2 bucket (resolves on-the-fly and saves to R2 if missing)
router.get('/thumbnail/:id', checkAuth(false), async (req, res) => {
  const { id } = req.params;
  const r2Key = `thumbnails/${id}.jpg`;
  
  try {
    // 1. Check if the thumbnail is already saved in Cloudflare R2
    const exists = await fileExistsInR2(r2Key);
    if (exists) {
      console.log(`[Thumbnail API] Serving cached R2 image for video ${id}`);
      const r2Stream = await getFileStreamFromR2(r2Key);
      if (r2Stream) {
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable'); // Cache for 7 days
        return r2Stream.pipe(res);
      }
    }

    // 2. If it does not exist in R2, fetch the raw metadata to resolve from TeraBox
    const docRef = db.collection('videos').doc(id);
    let videoData = null;
    const cachedEntry = memoryCache.details.get(id);
    if (cachedEntry && (Date.now() - cachedEntry.timestamp < 10 * 60 * 1000)) {
      videoData = cachedEntry.data;
    } else {
      const doc = await docRef.get();
      if (!doc.exists) {
        return res.status(404).send('Video not found');
      }
      videoData = doc.data();
      memoryCache.details.set(id, { data: videoData, timestamp: Date.now() });
    }

    if (videoData.rawUrl || videoData.shortUrl) {
      console.log(`[Thumbnail API] Video ${id} not found in R2. Resolving from TeraBox on-the-fly...`);
      try {
        const customCookie = req.headers['x-terabox-cookie'] || null;
        const { parsedData: freshParsed } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, customCookie, req.user);

        if (freshParsed && freshParsed.thumbnail) {
          // Upload to R2 (takes ~150-200ms)
          await uploadFromUrlToR2(freshParsed.thumbnail, r2Key);
          
          // Serve it directly from R2
          const r2Stream = await getFileStreamFromR2(r2Key);
          if (r2Stream) {
            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
            return r2Stream.pipe(res);
          }
          
          // Redirect fallback if R2 streaming fails
          return res.redirect(302, freshParsed.thumbnail);
        }
      } catch (err) {
        console.warn(`[Thumbnail API] Failed to resolve fresh thumbnail on-the-fly:`, err.message);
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
  let rawUrl = null;
  let videoId = req.query.videoId || null;

  if (req.query.token) {
    try {
      const decrypted = decryptStreamToken(req.query.token);
      const parsed = JSON.parse(decrypted);
      dlink = parsed.dlink;
      ndus = parsed.ndus || ndus;
      rawUrl = parsed.rawUrl;
      videoId = parsed.videoId || videoId;

      // On-the-fly resolution from Raw URL if dlink is not present in token
      if (!dlink && rawUrl) {
        console.log(`[Video Proxy] Resolving raw URL on-the-fly: ${rawUrl}`);
        const resolved = await parseWithCookieRotation(rawUrl, ndus, req.user);
        dlink = resolved.parsedData.dlink;
        ndus = resolved.activeCookie || ndus;
      }
    } catch (err) {
      console.error('[Video Proxy] Token decryption/resolution failed:', err.message);
      return res.status(400).send('Invalid or expired stream token');
    }
  }

  // Retrieve rawUrl from Firestore if missing but videoId is available
  if (!rawUrl && videoId) {
    try {
      const cachedEntry = memoryCache.details.get(videoId);
      if (cachedEntry && (Date.now() - cachedEntry.timestamp < 10 * 60 * 1000)) {
        rawUrl = cachedEntry.data.rawUrl || cachedEntry.data.shortUrl || null;
        console.log(`[Video Proxy] Loaded rawUrl from memoryCache for videoId ${videoId}: ${rawUrl}`);
      } else {
        const doc = await db.collection('videos').doc(videoId).get();
        if (doc.exists) {
          const data = doc.data();
          rawUrl = data.rawUrl || data.shortUrl || null;
          memoryCache.details.set(videoId, { data, timestamp: Date.now() });
          console.log(`[Video Proxy] Pre-loaded rawUrl from Firestore and cached: ${rawUrl}`);
        }
      }
    } catch (dbErr) {
      console.error(`[Video Proxy] Failed to fetch rawUrl for videoId ${videoId}:`, dbErr.message);
    }
  }

  if (!dlink) {
    return res.status(400).send('Url or token query parameter is required');
  }

  const clientRange = req.headers.get ? req.headers.get('Range') : req.headers['range'];
  
  // Super advanced proxy: Simulate a real Chrome user browser
  const refererUrl = getRefererForUrl(dlink);
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Connection': 'keep-alive',
    'Sec-Ch-Ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'video',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Site': 'cross-site',
    'Referer': refererUrl
  };

  if (ndus) {
    headers['Cookie'] = `ndus=${ndus}; lang=en;`;
  }
  if (clientRange) {
    headers['Range'] = clientRange;
  }

  try {
    let currentProxyReq = null;

    const startProxy = (targetUrl, redirectCount = 0, retryCount = 0) => {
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
        
        const triggerFallback = (statusCode = 503, reasonMsg = "error") => {
          console.warn(`[Video Proxy] Intercepted stream failure (Reason: ${reasonMsg}, Status: ${statusCode}). Attempting transparent re-resolution. Retry count: ${retryCount}`);
          currentProxyReq.destroy();

          if (retryCount >= 3) {
            console.error(`[Video Proxy] Max retries (${retryCount}) reached. Aborting stream.`);
            if (!res.headersSent) {
              res.status(statusCode).send(`Stream proxy error: Max fallback retries reached.`);
            }
            return;
          }

          // Record failure on current cookie to mark it as dead/unstable in Firestore
          if (ndus) {
            recordCookieFailure(ndus).catch(e => {
              console.error(`[Video Proxy] Error recording cookie failure:`, e.message);
            });
          }

          const proceedWithFallback = (resolvedRawUrl) => {
            console.log(`[Video Proxy] Running parseWithCookieRotation on ${resolvedRawUrl} with forceRefresh...`);
            parseWithCookieRotation(resolvedRawUrl, null, req.user, { forceRefresh: true })
              .then((resolved) => {
                const freshDlink = resolved.parsedData.dlink;
                const freshCookie = resolved.activeCookie || ndus;

                console.log(`[Video Proxy] Successfully re-resolved link. Retrying stream proxy...`);

                // Update current cookie and target link
                ndus = freshCookie;
                dlink = freshDlink;

                // Update headers with fresh cookie and computed Referer
                if (freshCookie) {
                  headers['Cookie'] = `ndus=${freshCookie}; lang=en;`;
                } else {
                  delete headers['Cookie'];
                }
                headers['Referer'] = getRefererForUrl(freshDlink);

                startProxy(freshDlink, 0, retryCount + 1);
              })
              .catch((err) => {
                console.error(`[Video Proxy] Re-resolution fallback failed:`, err.message);
                if (!res.headersSent) {
                  res.status(statusCode).send(`Stream proxy error: ${statusCode} (fallback failed: ${err.message})`);
                }
              });
          };

          if (!rawUrl && videoId) {
            console.log(`[Video Proxy] rawUrl missing in fallback. Fetching from Firestore for videoId: ${videoId}`);
            db.collection('videos').doc(videoId).get()
              .then(doc => {
                if (doc.exists) {
                  rawUrl = doc.data().rawUrl || doc.data().shortUrl || null;
                  console.log(`[Video Proxy] Found rawUrl in Firestore: ${rawUrl}`);
                }
                if (!rawUrl) {
                  throw new Error(`rawUrl not found in Firestore videos doc for ${videoId}`);
                }
                proceedWithFallback(rawUrl);
              })
              .catch(dbErr => {
                console.error(`[Video Proxy] Failed to resolve rawUrl from DB:`, dbErr.message);
                if (!res.headersSent) {
                  res.status(statusCode).send(`Stream proxy error: ${statusCode} (failed to resolve rawUrl: ${dbErr.message})`);
                }
              });
          } else if (rawUrl) {
            proceedWithFallback(rawUrl);
          } else {
            console.error(`[Video Proxy] Cannot trigger fallback: rawUrl and videoId are both missing.`);
            if (!res.headersSent) {
              res.status(statusCode).send(`Stream proxy error: ${statusCode} (cannot fallback: missing rawUrl/videoId)`);
            }
          }
        };

        // Intercept play link expiry/failure (e.g. 403, 410) and fallback dynamically
        if (proxyRes.statusCode >= 400) {
          triggerFallback(proxyRes.statusCode, `Status code ${proxyRes.statusCode}`);
          return;
        }

        // Handle redirect internally to avoid exposing foreign locations to CORS-restricted client fetches
        if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
          let nextUrl = proxyRes.headers.location;
          if (!nextUrl.startsWith('http')) {
            nextUrl = new URL(nextUrl, targetUrl).href;
          }
          console.log(`[Video Proxy] Redirect ${redirectCount + 1} to: ${nextUrl}`);
          currentProxyReq.destroy();
          return startProxy(nextUrl, redirectCount + 1, retryCount);
        }

        // Intercept fake 200/206 OK responses with JSON error payload
        if (proxyRes.statusCode === 200 || proxyRes.statusCode === 206) {
          let dataHandled = false;

          const onData = (chunk) => {
            if (dataHandled) return;
            dataHandled = true;
            proxyRes.off('end', onEnd);

            const str = chunk.toString('utf8', 0, 500);
            if (str.includes('"errno"') && (str.includes('need verify') || str.includes('400310') || str.includes('460020'))) {
              console.warn(`[Video Proxy] Detected TeraBox error JSON inside ${proxyRes.statusCode} response stream:`, str);
              triggerFallback(503, "TeraBox verification required JSON error");
              return;
            }

            // Normal flow: unshift chunk and pipe
            proxyRes.unshift(chunk);

            const fileName = req.query.file_name || 'video.mp4';
            const isDownload = req.query.download === 'true';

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

            Object.keys(outgoingHeaders).forEach(key => {
              if (outgoingHeaders[key] === undefined) {
                delete outgoingHeaders[key];
              }
            });

            res.writeHead(proxyRes.statusCode, outgoingHeaders);
            proxyRes.pipe(res);
          };

          const onEnd = () => {
            if (dataHandled) return;
            dataHandled = true;
            proxyRes.off('data', onData);

            const fileName = req.query.file_name || 'video.mp4';
            const isDownload = req.query.download === 'true';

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

            Object.keys(outgoingHeaders).forEach(key => {
              if (outgoingHeaders[key] === undefined) {
                delete outgoingHeaders[key];
              }
            });

            res.writeHead(proxyRes.statusCode, outgoingHeaders);
            res.end();
          };

          proxyRes.once('data', onData);
          proxyRes.once('end', onEnd);
          return;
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
        console.error('[Video Proxy] Stream connection error:', error.message);
        triggerFallback(500, `Stream connection error: ${error.message}`);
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
  const { videoId, title, size, rawUrl, shortUrl, fs_id, thumbnail } = req.body;
  if (!videoId) return res.status(400).json({ status: 'error', message: 'videoId is required' });

  try {
    const videoRef = db.collection('videos').doc(videoId);
    
    // Use in-memory cache first to avoid Firestore read if video is already known
    const cachedVideoEntry = memoryCache.details.get(videoId);
    let videoDoc = null;
    let videoDocExists = false;
    let videoData = cachedVideoEntry?.data || null;
    
    if (!videoData) {
      videoDoc = await videoRef.get();
      videoDocExists = videoDoc.exists;
      if (videoDocExists) {
        videoData = videoDoc.data();
      }
    } else {
      videoDocExists = true;
    }
    
    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const permanentThumbnailUrl = thumbnail || `${protocol}://${host}/api/video/thumbnail/${videoId}`;

    let earnedCoin = false;
    let newCoinCount = null;

    if (!videoDocExists) {
      // Create and save the video document in Firestore upon its very first play
      if (!rawUrl || !title) {
        return res.status(400).json({ 
          status: 'error', 
          message: 'Video metadata (title, rawUrl) is missing. Cannot register video on first play.' 
        });
      }

      const videoCache = {
        id: videoId,
        shortUrl: shortUrl || "",
        rawUrl: rawUrl,
        fs_id: fs_id || "",
        title: title,
        size: size || "",
        thumbnail: permanentThumbnailUrl,
        parsedAt: new Date(),
        viewsCount: 0,
        downloadsCount: 0,
        likesCount: 0,
        isFeatured: false,
        isNew: false,
        addedBy: (req.user && req.user.uid !== 'guest') ? req.user.uid : null,
        
        // Cache fields for details acceleration
        dlink: req.body.dlink || "",
        dlinkNdus: req.body.activeCookie || req.body.ndus || "",
        dlinkCachedAt: req.body.dlink ? new Date() : null,
        directCdnUrl: req.body.directCdnUrl || "",
        directCdnUrlCachedAt: req.body.directCdnUrl ? new Date() : null,
        sign: req.body.sign || "",
        shareid: req.body.shareid || "",
        uk: req.body.uk || "",
        timestamp: req.body.timestamp || ""
      };
      await videoRef.set(videoCache);
      console.log(`[Video Play] Registered video ${videoId} in Firestore on first play.`);

      // Award coin to the authenticated user since the video is completely new to the DB
      if (req.user && req.user.uid !== 'guest') {
        const userRef = db.collection('users').doc(req.user.uid);
        const userDoc = await userRef.get();
        if (userDoc.exists) {
          const currentCoins = userDoc.data().coins || 0;
          newCoinCount = currentCoins + 1;
          await userRef.update({ coins: newCoinCount });
          earnedCoin = true;
          console.log(`[Video Play] Awarded 1 coin to user ${req.user.uid} for first play of new video ${videoId}. New balance: ${newCoinCount} coins.`);
        }
      }
    } else {
      // Increment views count in video doc
      const currentViews = videoData.viewsCount || 0;
      const updates = { viewsCount: currentViews + 1 };
      
      if (thumbnail && (!videoData.thumbnail || videoData.thumbnail.includes('/api/video/thumbnail/') || videoData.thumbnail.includes('picsum.photos'))) {
        updates.thumbnail = thumbnail;
      }

      // Sync fresh streaming caches if client provides them
      if (req.body.dlink) {
        updates.dlink = req.body.dlink;
        updates.dlinkNdus = req.body.activeCookie || req.body.ndus || "";
        updates.dlinkCachedAt = new Date();
      }
      if (req.body.directCdnUrl) {
        updates.directCdnUrl = req.body.directCdnUrl;
        updates.directCdnUrlCachedAt = new Date();
      }
      if (req.body.sign) updates.sign = req.body.sign;
      if (req.body.shareid) updates.shareid = req.body.shareid;
      if (req.body.uk) updates.uk = req.body.uk;
      if (req.body.timestamp) updates.timestamp = req.body.timestamp;

      // Check if it's eligible for a coin reward
      if (videoData.isNew === true) {
        updates.isNew = false; // Reset the flag so coins aren't earned again

        if (req.user && req.user.uid !== 'guest') {
          // If addedBy exists, only award if it matches the current user.
          // If addedBy is null/missing (e.g. from guest), any registered user who plays it first gets it.
          if (!videoData.addedBy || videoData.addedBy === req.user.uid) {
            const userRef = db.collection('users').doc(req.user.uid);
            const userDoc = await userRef.get();
            if (userDoc.exists) {
              const currentCoins = userDoc.data().coins || 0;
              newCoinCount = currentCoins + 1;
              await userRef.update({ coins: newCoinCount });
              earnedCoin = true;
              console.log(`[Video Play] Awarded 1 coin to user ${req.user.uid} for first watch of new video ${videoId}.`);
            }
          }
        }
      }
      await videoRef.update(updates);
      // Evict details cache to keep Firestore in sync with cache
      memoryCache.details.delete(videoId);
    }

    // If user is logged in (not guest), save/update history and stats in a single batch
    if (req.user && req.user.uid !== 'guest') {
      const historyId = `${req.user.uid}_${videoId}`;
      const historyRef = db.collection('history').doc(historyId);
      const userRef = db.collection('users').doc(req.user.uid);
      
      // Fetch user doc once for both stats and limitUsage
      const userDoc = await userRef.get();
      
      const historyWrite = historyRef.set({
        id: historyId,
        uid: req.user.uid,
        videoId,
        watchedAt: new Date(),
        progress: 0,
        duration: 0
      }, { merge: true });

      // Update user statistics
      let statsWrite = Promise.resolve();
      if (userDoc.exists) {
        const userData = userDoc.data();
        const stats = userData.stats || { streamsCount: 0, downloadsCount: 0 };
        stats.streamsCount += 1;
        statsWrite = userRef.update({ stats });
      }

      await Promise.all([historyWrite, statsWrite]);
    }

    // Increment limit usage on successful stream track
    await incrementLimit(req.user, videoId, req.ip);
    await incrementStat('totalStreams', 1);

    // Fetch updated limitUsage for the response
    let updatedLimitUsage = null;
    if (req.user && req.user.uid !== 'guest') {
      // Re-read user to get updated limitUsage (after incrementLimit may have modified it)
      const freshUserDoc = await db.collection('users').doc(req.user.uid).get();
      if (freshUserDoc.exists) {
        updatedLimitUsage = freshUserDoc.data().limitUsage || null;
      }
    }

    res.json({ 
      status: 'success', 
      message: 'Stream tracked successfully.',
      earnedCoin,
      coins: newCoinCount,
      limitUsage: updatedLimitUsage
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4. POST /api/video/download
// Track video download request
router.post('/download', checkAuth(false), async (req, res) => {
  const { videoId, title, size, rawUrl, shortUrl, fs_id, thumbnail } = req.body;
  if (!videoId) return res.status(400).json({ status: 'error', message: 'videoId is required' });

  try {
    // Limit check
    const limitCheck = await checkLimit(req.user, videoId, req.ip);
    if (!limitCheck.allowed) {
      return res.status(403).json({ status: 'error', message: limitCheck.message });
    }

    const videoRef = db.collection('videos').doc(videoId);
    const videoDoc = await videoRef.get();
    
    let videoData = null;
    
    if (!videoDoc.exists) {
      // Create and save the video document in Firestore upon its very first download
      if (!rawUrl || !title) {
        return res.status(400).json({ 
          status: 'error', 
          message: 'Video metadata (title, rawUrl) is missing. Cannot register video on download.' 
        });
      }

      const host = req.get('host');
      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      const permanentThumbnailUrl = thumbnail || `${protocol}://${host}/api/video/thumbnail/${videoId}`;

      videoData = {
        id: videoId,
        shortUrl: shortUrl || "",
        rawUrl: rawUrl,
        fs_id: fs_id || "",
        title: title,
        size: size || "",
        thumbnail: permanentThumbnailUrl,
        parsedAt: new Date(),
        viewsCount: 0,
        downloadsCount: 1,
        likesCount: 0,
        isFeatured: false,
        
        // Cache fields for details acceleration
        dlink: req.body.dlink || "",
        dlinkNdus: req.body.activeCookie || req.body.ndus || "",
        dlinkCachedAt: req.body.dlink ? new Date() : null,
        directCdnUrl: req.body.directCdnUrl || "",
        directCdnUrlCachedAt: req.body.directCdnUrl ? new Date() : null,
        sign: req.body.sign || "",
        shareid: req.body.shareid || "",
        uk: req.body.uk || "",
        timestamp: req.body.timestamp || ""
      };
      await videoRef.set(videoData);
      console.log(`[Video Download] Registered video ${videoId} in Firestore on download.`);
    } else {
      videoData = videoDoc.data();
      // Increment downloads count in video doc
      const currentDownloads = videoData.downloadsCount || 0;
      const updates = { downloadsCount: currentDownloads + 1 };
      
      if (thumbnail && (!videoData.thumbnail || videoData.thumbnail.includes('/api/video/thumbnail/') || videoData.thumbnail.includes('picsum.photos'))) {
        updates.thumbnail = thumbnail;
        videoData.thumbnail = thumbnail;
      }

      // Sync fresh streaming caches if client provides them
      if (req.body.dlink) {
        updates.dlink = req.body.dlink;
        updates.dlinkNdus = req.body.activeCookie || req.body.ndus || "";
        updates.dlinkCachedAt = new Date();
      }
      if (req.body.directCdnUrl) {
        updates.directCdnUrl = req.body.directCdnUrl;
        updates.directCdnUrlCachedAt = new Date();
      }
      if (req.body.sign) updates.sign = req.body.sign;
      if (req.body.shareid) updates.shareid = req.body.shareid;
      if (req.body.uk) updates.uk = req.body.uk;
      if (req.body.timestamp) updates.timestamp = req.body.timestamp;

      await videoRef.update(updates);
      videoData.downloadsCount = currentDownloads + 1;
      // Evict details cache to keep Firestore in sync with cache
      memoryCache.details.delete(videoId);
    }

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

    const customCookie = req.headers['x-terabox-cookie'] || null;
    let freshDlink = "";
    let activeCookie = "";

    try {
      const { parsedData, activeCookie: resolvedCookie } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, customCookie, req.user);
      freshDlink = parsedData.dlink;
      activeCookie = resolvedCookie;
    } catch (err) {
      console.warn(`[Download API] Failed to resolve fresh dlink on-the-fly:`, err.message);
    }

    let downloadLink = "";
    if (freshDlink) {
      const host = req.get('host');
      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      
      const tokenPayload = JSON.stringify({ dlink: freshDlink, ndus: activeCookie });
      const token = encryptStreamToken(tokenPayload);
      const cleanTitle = (videoData.title || 'video.mp4')
        .replace(/[^\w\s\-\.]/g, '')
        .replace(/\s+/g, '-');
      const fileName = encodeURIComponent(cleanTitle);
      
      downloadLink = `${protocol}://${host}/api/video/stream?token=${encodeURIComponent(token)}&file_name=${fileName}&download=true`;
    }

    // Increment limit usage on successful download request
    await incrementLimit(req.user, videoId, req.ip);
    await incrementStat('totalDownloads', 1);

    let updatedLimitUsage = null;
    if (req.user && req.user.uid !== 'guest') {
      const userDoc = await db.collection('users').doc(req.user.uid).get();
      if (userDoc.exists) {
        updatedLimitUsage = userDoc.data().limitUsage || null;
      }
    }

    res.json({
      status: 'success',
      message: 'Download registered.',
      dlink: downloadLink,
      limitUsage: updatedLimitUsage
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

    const dlDocs = snapshot.docs.map(doc => doc.data()).filter(d => !!d.videoId);
    if (dlDocs.length === 0) {
      return res.json({ status: 'success', data: [] });
    }

    // Resolve unique video details in a single batch read to minimize Firestore reads
    const uniqueVideoIds = [...new Set(dlDocs.map(d => d.videoId))];
    const videoRefs = uniqueVideoIds.map(id => db.collection('videos').doc(id));
    const videoDocs = await db.getAll(...videoRefs);

    const videoMap = {};
    videoDocs.forEach(doc => {
      if (doc.exists) {
        videoMap[doc.id] = doc.data();
      }
    });

    const downloadItems = [];
    dlDocs.forEach(dlData => {
      const vData = videoMap[dlData.videoId];
      if (vData) {
        downloadItems.push({
          id: dlData.id,
          videoId: dlData.videoId,
          status: dlData.status || 'completed',
          progress: dlData.progress || 100,
          downloadedAt: dlData.downloadedAt,
          title: vData.title,
          size: vData.size,
          thumbnail: vData.thumbnail || buildThumbnailUrl(protocol, host, dlData.videoId),
        });
      }
    });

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
// Fetch video info from the system and generate a streaming URL.
// OPTIMIZED: Serves instantly from cached dlink. Background-refreshes and caches if stale.
router.get('/details', checkAuth(false), async (req, res) => {
  const { id, forceRefresh } = req.query;
  if (!id) return res.status(400).json({ status: 'error', message: 'id is required' });

  if (forceRefresh === 'true') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=120');
    res.setHeader('Vary', 'Accept-Encoding, X-Terabox-Cookie, Authorization');
  }

  try {
    // Limit check
    const limitCheck = await checkLimit(req.user, id, req.ip);
    if (!limitCheck.allowed) {
      return res.status(403).json({ status: 'error', message: limitCheck.message });
    }

    // In-memory cache check to prevent Firestore reads on active playbacks
    const docRef = db.collection('videos').doc(id);
    let now = Date.now();
    let videoData = null;
    const cachedEntry = memoryCache.details.get(id);

    if (cachedEntry && (now - cachedEntry.timestamp < 30 * 60 * 1000)) { // 30 minutes TTL
      videoData = cachedEntry.data;
    } else {
      const doc = await docRef.get();
      if (!doc.exists) {
        return res.status(404).json({ status: 'error', message: 'Video details not found' });
      }
      videoData = doc.data();
      memoryCache.details.set(id, { data: videoData, timestamp: now });
    }

    // Check if the video is hidden/reported
    if (videoData.status === 'hidden') {
      const isAdmin = req.user && req.user.role === 'admin';
      if (!isAdmin) {
        return res.status(403).json({
          status: 'error',
          message: 'This video has been reported and is currently under moderator review.'
        });
      }
    }

    const host = req.get('host');
    const protocol = getProtocol(req);
    const customCookie = req.headers['x-terabox-cookie'] || null;
    const rawUrl = videoData.rawUrl || videoData.shortUrl;
    const workerUrl = selectWorkerUrl();

    // ═══════════════════════════════════════════════════════════════════════════
    // ⚡ INSTANT DLINK CACHE CHECK
    // TeraBox dlinks expire every ~8 hours. We cache them on the video document
    // with a 2-hour safety window. This turns the 5-10s TeraBox API call into
    // a near-zero-cost Firestore field read.
    // ═══════════════════════════════════════════════════════════════════════════
    const DLINK_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
    const CDN_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
    now = Date.now();

    let freshDlink = '';
    let resolvedCookie = '';
    let cachedMeta = { sign: '', shareid: '', uk: '', timestamp: '' };
    let directCdnUrl = '';

    const cachedDlinkTs = videoData.dlinkCachedAt
      ? (videoData.dlinkCachedAt._seconds ? videoData.dlinkCachedAt._seconds * 1000 : new Date(videoData.dlinkCachedAt).getTime())
      : 0;
    const cachedDlinkAge = now - cachedDlinkTs;

    const cachedCdnTs = videoData.directCdnUrlCachedAt
      ? (videoData.directCdnUrlCachedAt._seconds ? videoData.directCdnUrlCachedAt._seconds * 1000 : new Date(videoData.directCdnUrlCachedAt).getTime())
      : 0;
    const cachedCdnAge = now - cachedCdnTs;

    const hasFreshCachedDlink = (
      !customCookie &&
      forceRefresh !== 'true' &&
      videoData.dlink &&
      cachedDlinkAge < DLINK_CACHE_TTL_MS
    );

    if (hasFreshCachedDlink) {
      // ✅ INSTANT PATH: dlink is cached and fresh — serving instantly
      console.log(`[Details API] ⚡ Cache HIT for video ${id} (age: ${Math.round(cachedDlinkAge / 60000)}min). Serving instantly.`);
      freshDlink = videoData.dlink;
      resolvedCookie = videoData.dlinkNdus || '';
      cachedMeta = {
        sign: videoData.sign || '',
        shareid: videoData.shareid || '',
        uk: videoData.uk || '',
        timestamp: videoData.timestamp || ''
      };

      // Check if we also have a fresh directCdnUrl
      if (videoData.directCdnUrl && cachedCdnAge < CDN_CACHE_TTL_MS) {
        directCdnUrl = videoData.directCdnUrl;
        console.log(`[Details API] ⚡ Cache HIT for directCdnUrl for video ${id}`);
      } else {
        // Blockingly resolve direct CDN URL to ensure the client gets maximum speed playback immediately
        console.log(`[Details API] dlink is fresh but directCdnUrl is stale/missing. Blockingly resolving...`);
        directCdnUrl = await resolveDirectCdnUrl(freshDlink, resolvedCookie, workerUrl);
        if (directCdnUrl) {
          await docRef.update({
            directCdnUrl: directCdnUrl,
            directCdnUrlCachedAt: new Date()
          }).catch(e => console.error('[Details API] Failed to update direct CDN URL:', e.message));
          memoryCache.details.delete(id);
        }
      }
    } else {
      // 🔄 CACHE MISS PATH: Blockingly resolve the dlink to ensure the client gets a fresh, working play URL immediately
      console.log(`[Details API] 🔄 Cache MISS for video ${id}. Blockingly resolving dlink & CDN URL...`);
      try {
        const resolved = await parseWithCookieRotation(rawUrl, customCookie, req.user, { forceRefresh: forceRefresh === 'true', workerUrl });
        freshDlink = resolved.parsedData?.dlink || '';
        resolvedCookie = resolved.activeCookie || '';
        const parsed = resolved.parsedData || {};

        if (freshDlink) {
          // Blockingly resolve direct CDN URL for max speed
          console.log(`[Details API] Blockingly resolving direct CDN URL on cache miss...`);
          directCdnUrl = await resolveDirectCdnUrl(freshDlink, resolvedCookie, workerUrl);

          const updatePayload = {
            dlink: freshDlink,
            dlinkNdus: resolvedCookie,
            dlinkCachedAt: new Date(),
            sign: parsed.sign || videoData.sign || '',
            shareid: parsed.shareid || videoData.shareid || '',
            uk: parsed.uk || videoData.uk || '',
            timestamp: parsed.timestamp || videoData.timestamp || ''
          };

          if (directCdnUrl) {
            updatePayload.directCdnUrl = directCdnUrl;
            updatePayload.directCdnUrlCachedAt = new Date();
          }

          await docRef.update(updatePayload).catch(e => console.error('[Details API] Failed to update video data on cache miss:', e.message));
          memoryCache.details.delete(id);

          cachedMeta = {
            sign: parsed.sign || videoData.sign || '',
            shareid: parsed.shareid || videoData.shareid || '',
            uk: parsed.uk || videoData.uk || '',
            timestamp: parsed.timestamp || videoData.timestamp || ''
          };
          console.log(`[Details API] ✅ Dlink and CDN URL resolved and cached in Firestore for video ${id}`);
        }
      } catch (parseErr) {
        console.error(`[Details API] Blocking dlink resolution failed for video ${id}:`, parseErr.message);
        // Fall back to returning rawUrl proxy token as absolute fallback
        const systemNdus = await selectActiveCookie(req.user, { isPaste: false });
        resolvedCookie = systemNdus || '';
      }
    }

    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, freshDlink || rawUrl, resolvedCookie, videoData.title, id, rawUrl, workerUrl);
    const streamTokenMatch = proxyStreamUrl.match(/[?&]token=([^&]+)/);
    const streamToken = streamTokenMatch ? streamTokenMatch[1] : '';
    const hlsMasterUrl = `${protocol}://${host}/api/video/hls/master/${id}${streamToken ? `?token=${streamToken}` : ''}`;

    const runtimeVideoData = {
      ...videoData,
      thumbnail: videoData.thumbnail || buildThumbnailUrl(protocol, host, id),
      // streamUrl = worker proxy (global, always works)
      // directCdnUrl = fast-path RAW CDN (may be region-locked, frontend tries first)
      streamUrl: proxyStreamUrl,
      hlsMasterUrl: hlsMasterUrl,
      dlink: freshDlink,
      directCdnUrl: directCdnUrl || videoData.directCdnUrl || '',
      activeCookie: resolvedCookie,
      uk: cachedMeta.uk,
      shareid: cachedMeta.shareid,
      sign: cachedMeta.sign,
      timestamp: cachedMeta.timestamp
    };

    res.json({ status: 'success', data: runtimeVideoData });
  } catch (error) {
    console.error('[Details API] Details resolution error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5b. POST /api/video/report
// File a report for a video and instantly hide it from public view
router.post('/report', checkAuth(false), async (req, res) => {
  const { videoId, reason } = req.body;
  if (!videoId) {
    return res.status(400).json({ status: 'error', message: 'videoId is required.' });
  }

  try {
    const videoRef = db.collection('videos').doc(videoId);
    const videoDoc = await videoRef.get();
    if (!videoDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video not found.' });
    }

    // Instantly update status of the video to hidden and evict from details cache
    await videoRef.update({ status: 'hidden' });
    memoryCache.details.delete(videoId);

    // Save report document
    const reportId = `rep_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const reportData = {
      id: reportId,
      videoId,
      videoTitle: videoDoc.data().title || "Untitled Video",
      reason: reason || "No reason specified",
      reportedBy: req.user ? req.user.uid : 'guest',
      createdAt: new Date(),
      status: 'pending'
    };

    await db.collection('reports').doc(reportId).set(reportData);

    res.json({
      status: 'success',
      message: 'Video has been successfully reported and hidden from public view.',
      data: reportData
    });
  } catch (error) {
    console.error('[Video API] Report submission error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// Note: memoryCache moved to top of file to prevent ReferenceErrors during initialization

// 6. GET /api/video/search
// Search public cached videos with pagination
router.get('/search', checkAuth(false), async (req, res) => {
  const { query, order, limit = 30, lastKey } = req.query;
  const limitVal = parseInt(limit) || 30;

  try {
    if (req.query.forceRefresh === 'true') {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=60');
      res.setHeader('Vary', 'Accept-Encoding, X-Terabox-Cookie, Authorization');
    }

    let list = [];
    let nextLastKey = null;

    if (query && query.trim()) {
      const now = Date.now();
      const cacheEntry = memoryCache.searchBase;
      let cachedList = null;

      if (cacheEntry.data && (now - cacheEntry.timestamp < cacheEntry.ttl)) {
        cachedList = cacheEntry.data;
      } else {
        console.log('[Firestore Cache] Loading 300 recent videos for text search...');
        const snapshot = await db.collection('videos')
          .orderBy('parsedAt', 'desc')
          .limit(300)
          .get();

        const rawList = [];
        snapshot.forEach(doc => {
          rawList.push(doc.data());
        });
        cacheEntry.data = rawList;
        cacheEntry.timestamp = now;
        cachedList = rawList;
      }

      list = [...cachedList];

      const q = query.toLowerCase().trim();
      list = list.filter(v => (v.title || '').toLowerCase().includes(q));
      list = list.filter(v => v.status !== 'hidden');

      if (order === 'viewsCount') {
        list.sort((a, b) => (b.viewsCount || 0) - (a.viewsCount || 0));
      } else if (order === 'trending') {
        list.forEach(v => {
          const ageHours = (now - getParsedAtMs(v.parsedAt)) / (3600 * 1000);
          v.trendingScore = (v.viewsCount || 0) / Math.pow(ageHours + 2, 1.2);
        });
        list.sort((a, b) => (b.trendingScore || 0) - (a.trendingScore || 0));
      } else if (order === 'forYou') {
        const seedVal = parseInt(req.query.seed) || 0;
        list.forEach(v => {
          let hash = 0;
          for (let i = 0; i < (v.id || '').length; i++) {
             hash = ((hash << 5) - hash) + v.id.charCodeAt(i);
             hash |= 0;
          }
          const currentHour = Math.floor(Date.now() / (1000 * 60 * 60)) + seedVal;
          v.forYouScore = Math.abs(hash * currentHour) % 10000;
        });
        list.sort((a, b) => (b.forYouScore || 0) - (a.forYouScore || 0));
      } else {
        list.sort((a, b) => {
          const tA = getParsedAtMs(a.parsedAt);
          const tB = getParsedAtMs(b.parsedAt);
          return tB - tA;
        });
      }

      list = list.slice(0, limitVal);
    } else {
      if (order === 'trending') {
        const now = Date.now();
        const cacheEntry = memoryCache.trending;
        let cachedList = null;

        if (cacheEntry.data && (now - cacheEntry.timestamp < cacheEntry.ttl)) {
          cachedList = cacheEntry.data;
        } else {
          console.log('[Firestore Cache] Compiling top 500 trending videos...');
          const snapshot = await db.collection('videos')
            .orderBy('viewsCount', 'desc')
            .limit(500)
            .get();

          const rawList = [];
          snapshot.forEach(doc => {
            rawList.push(doc.data());
          });
          cacheEntry.data = rawList;
          cacheEntry.timestamp = now;
          cachedList = rawList;
        }

        list = [...cachedList];
        list = list.filter(v => v.status !== 'hidden');

        const DAY_MS = 24 * 60 * 60 * 1000;
        list.forEach(v => {
          const ageMs = now - getParsedAtMs(v.parsedAt);
          const ageDays = ageMs / DAY_MS;
          const views = v.viewsCount || 0;

          let timeBoost = 1.0;
          if (ageDays <= 7) timeBoost = 3.0;
          else if (ageDays <= 30) timeBoost = 2.0;
          else if (ageDays <= 90) timeBoost = 1.5;

          v.trendingScore = views * timeBoost;
        });

        list.sort((a, b) => (b.trendingScore || 0) - (a.trendingScore || 0));

        let startIndex = 0;
        if (lastKey) {
          const idx = list.findIndex(v => v.id === lastKey);
          if (idx !== -1) {
            startIndex = idx + 1;
          }
        }
        const paginatedList = list.slice(startIndex, startIndex + limitVal);
        if (startIndex + limitVal < list.length) {
          nextLastKey = paginatedList[paginatedList.length - 1].id;
        }
        list = paginatedList;
      } else if (order === 'forYou') {
        const now = Date.now();
        const cacheEntry = memoryCache.forYou;
        let cachedList = null;

        if (cacheEntry.data && (now - cacheEntry.timestamp < cacheEntry.ttl)) {
          cachedList = cacheEntry.data;
        } else {
          console.log('[Firestore Cache] Compiling top 200 videos for personalized recommendations...');
          const snapshot = await db.collection('videos')
            .orderBy('parsedAt', 'desc')
            .limit(200)
            .get();

          const rawList = [];
          snapshot.forEach(doc => {
            rawList.push(doc.data());
          });
          cacheEntry.data = rawList;
          cacheEntry.timestamp = now;
          cachedList = rawList;
        }

        list = [...cachedList];
        list = list.filter(v => v.status !== 'hidden');

        const seedVal = parseInt(req.query.seed) || 0;
        list.forEach(v => {
          let hash = 0;
          for (let i = 0; i < (v.id || '').length; i++) {
             hash = ((hash << 5) - hash) + v.id.charCodeAt(i);
             hash |= 0;
          }
          const currentHour = Math.floor(Date.now() / (1000 * 60 * 60)) + seedVal;
          v.forYouScore = Math.abs(hash * currentHour) % 10000;
        });

        list.sort((a, b) => (b.forYouScore || 0) - (a.forYouScore || 0));

        let startIndex = 0;
        if (lastKey) {
          const idx = list.findIndex(v => v.id === lastKey);
          if (idx !== -1) {
            startIndex = idx + 1;
          }
        }
        const paginatedList = list.slice(startIndex, startIndex + limitVal);
        if (startIndex + limitVal < list.length) {
          nextLastKey = paginatedList[paginatedList.length - 1].id;
        }
        list = paginatedList;
      } else {
        const now = Date.now();
        const forceRefresh = req.query.forceRefresh === 'true';

        // Cache the first page of default listings (no lastKey) to reduce landing page reads
        if (!lastKey && !forceRefresh) {
          const isPopular = order === 'viewsCount';
          const cacheEntry = isPopular ? memoryCache.popularBase : memoryCache.latestBase;

          if (cacheEntry.data && (now - cacheEntry.timestamp < cacheEntry.ttl)) {
            list = [...cacheEntry.data.list];
            nextLastKey = cacheEntry.data.nextLastKey;
          } else {
            console.log(`[Firestore Cache] Compiling first page of ${isPopular ? 'popular' : 'latest'} videos...`);
            let queryRef = db.collection('videos');

            if (isPopular) {
              queryRef = queryRef.orderBy('viewsCount', 'desc');
            } else {
              queryRef = queryRef.orderBy('parsedAt', 'desc');
            }

            const fetchLimit = limitVal + 5;
            queryRef = queryRef.limit(fetchLimit);

            const snapshot = await queryRef.get();
            const rawList = [];
            snapshot.forEach(doc => {
              rawList.push(doc.data());
            });

            let filteredList = rawList.filter(v => v.status !== 'hidden');
            filteredList = filteredList.slice(0, limitVal);

            let pageNextLastKey = null;
            if (filteredList.length >= limitVal) {
              pageNextLastKey = filteredList[filteredList.length - 1].id;
            }

            cacheEntry.data = {
              list: filteredList,
              nextLastKey: pageNextLastKey
            };
            cacheEntry.timestamp = now;

            list = [...filteredList];
            nextLastKey = pageNextLastKey;
          }
        } else {
          // Normal database pagination if lastKey is provided or forceRefresh is true
          let queryRef = db.collection('videos');

          if (order === 'viewsCount') {
            queryRef = queryRef.orderBy('viewsCount', 'desc');
          } else {
            queryRef = queryRef.orderBy('parsedAt', 'desc');
          }

          if (lastKey) {
            const lastDoc = await db.collection('videos').doc(lastKey).get();
            if (lastDoc.exists) {
              queryRef = queryRef.startAfter(lastDoc);
            }
          }

          const fetchLimit = limitVal + 5;
          queryRef = queryRef.limit(fetchLimit);

          const snapshot = await queryRef.get();
          snapshot.forEach(doc => {
            list.push(doc.data());
          });

          list = list.filter(v => v.status !== 'hidden');
          list = list.slice(0, limitVal);

          if (list.length >= limitVal) {
            nextLastKey = list[list.length - 1].id;
          }
        }
      }
    }

    const host = req.get('host');
    const protocol = getProtocol(req);
    const systemNdus = await selectActiveCookie(req.user, { isPaste: false });
    const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || '';

    list = list.map(v => ({
      ...v,
      thumbnail: v.thumbnail || buildThumbnailUrl(protocol, host, v.id),
      streamUrl: v.dlink ? buildProxyStreamUrl(protocol, host, v.dlink, activeNdus, v.title) : ""
    }));

    res.json({
      status: 'success',
      data: list,
      lastKey: nextLastKey
    });
  } catch (error) {
    console.error('[Video API] Search error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4d. GET /api/video/resolve-internal
// Private internal resolver for Cloudflare Worker to resolve raw TeraBox URLs on-the-fly
router.get('/resolve-internal', async (req, res) => {
  const { url, secret, videoId } = req.query;
  const forceRefresh = req.query.forceRefresh === 'true';
  const secretKey = process.env.STREAM_SECRET_KEY || 'default_secret_key_change_me_!';
  
  if (secret !== secretKey) {
    return res.status(401).json({ status: 'error', message: 'Unauthorized' });
  }
  if (!url) {
    return res.status(400).json({ status: 'error', message: 'url is required' });
  }

  try {
    const { parsedData, activeCookie } = await parseWithCookieRotation(url, null, null, { forceRefresh });

    res.json({
      status: 'success',
      dlink: parsedData.dlink,
      activeCookie: activeCookie
    });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// HLS Master Playlist Route
router.get('/hls/master/:id', checkAuth(false), async (req, res) => {
  const { id } = req.params;
  const { token } = req.query;
  try {
    let exists = false;
    const cachedEntry = memoryCache.details.get(id);
    if (cachedEntry && (Date.now() - cachedEntry.timestamp < 10 * 60 * 1000)) {
      exists = true;
    } else {
      const videoRef = db.collection('videos').doc(id);
      const videoDoc = await videoRef.get();
      if (videoDoc.exists) {
        exists = true;
        memoryCache.details.set(id, { data: videoDoc.data(), timestamp: Date.now() });
      }
    }

    if (!exists) {
      return res.status(404).send('#EXTM3U\n#ERROR: Video not found');
    }

    const host = req.get('host');
    const protocol = getProtocol(req);
    const masterPlaylist = generateMasterPlaylist(protocol, host, id, token);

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
  const { id, quality, token } = req.query;
  if (!id || !quality) {
    return res.status(400).send('#EXTM3U\n#ERROR: Missing id or quality parameter');
  }

  let videoData = null;
  try {
    const cachedEntry = memoryCache.details.get(id);
    if (cachedEntry && (Date.now() - cachedEntry.timestamp < 10 * 60 * 1000)) {
      videoData = cachedEntry.data;
    } else {
      const videoRef = db.collection('videos').doc(id);
      const videoDoc = await videoRef.get();
      if (!videoDoc.exists) {
        return res.status(404).send('#EXTM3U\n#ERROR: Video details not found');
      }
      videoData = videoDoc.data();
      memoryCache.details.set(id, { data: videoData, timestamp: Date.now() });
    }
    
    // Extract ndus from token if present, otherwise fallback to checkAuth user
    let activeCookie = '';
    if (token) {
      try {
        const decryptedPayload = decryptStreamToken(token);
        const parsedToken = JSON.parse(decryptedPayload);
        activeCookie = parsedToken.ndus || '';
      } catch (tokenErr) {
        console.warn(`[HLS Playlist] Failed to decrypt token:`, tokenErr.message);
      }
    }

    if (!activeCookie) {
      const systemNdus = await selectActiveCookie(req.user, { isPaste: false });
      activeCookie = req.headers['x-terabox-cookie'] || systemNdus || '';
    }

    // Check if we have fresh cached metadata needed for HLS (within 2-hour safety window)
    const DLINK_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
    const now = Date.now();
    const cachedDlinkTs = videoData.dlinkCachedAt
      ? (videoData.dlinkCachedAt._seconds ? videoData.dlinkCachedAt._seconds * 1000 : new Date(videoData.dlinkCachedAt).getTime())
      : 0;
    const cachedDlinkAge = now - cachedDlinkTs;

    const hasFreshCachedMetadata = (
      videoData.dlink &&
      cachedDlinkAge < DLINK_CACHE_TTL_MS &&
      videoData.sign &&
      videoData.shareid &&
      videoData.uk &&
      videoData.timestamp &&
      videoData.fs_id
    );

    let freshParsed = null;

    if (hasFreshCachedMetadata) {
      console.log(`[HLS Playlist] ⚡ Cache HIT for video ${id} (age: ${Math.round(cachedDlinkAge / 60000)}min). Generating sub-playlist instantly.`);
      freshParsed = {
        shortUrl: videoData.shortUrl || extractShortUrl(videoData.rawUrl || videoData.shortUrl),
        uk: videoData.uk,
        shareid: videoData.shareid,
        fs_id: videoData.fs_id,
        sign: videoData.sign,
        timestamp: videoData.timestamp
      };
      if (videoData.dlinkNdus) {
        activeCookie = videoData.dlinkNdus;
      }
    } else {
      console.log(`[HLS Playlist] 🔄 Cache MISS or expired for video ${id}. Resolving via TeraBox API...`);
      const resolved = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, activeCookie);
      freshParsed = resolved.parsedData;
      activeCookie = resolved.activeCookie;
    }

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
      if (!videoData) {
        const docRef = db.collection('videos').doc(id);
        const videoDoc = await docRef.get();
        if (videoDoc.exists) {
          videoData = videoDoc.data();
          memoryCache.details.set(id, { data: videoData, timestamp: Date.now() });
        }
      }

      if (videoData) {
        const systemNdus = await selectActiveCookie(req.user, { isPaste: false });
        const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || '';
        
        // Dynamically resolve fallback stream URL on-the-fly
        const { parsedData: freshParsed, activeCookie } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, activeNdus);

        const host = req.get('host');
        const protocol = getProtocol(req);
        const fallbackUrl = buildProxyStreamUrl(protocol, host, freshParsed.dlink, activeCookie, freshParsed.title, id, videoData.rawUrl || videoData.shortUrl);
        
        return res.redirect(302, fallbackUrl);
      } else {
        res.status(404).send('#EXTM3U\n#ERROR: Video details not found in database');
      }
    } catch (_) {
      res.status(500).send(`#EXTM3U\n#ERROR: ${error.message}`);
    }
  }
});

router.clearDetailsCache = (videoId) => {
  if (memoryCache && memoryCache.details) {
    memoryCache.details.delete(videoId);
  }
};

router.parseWithCookieRotation = parseWithCookieRotation;

module.exports = router;
