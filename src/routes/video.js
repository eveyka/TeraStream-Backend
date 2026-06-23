const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { parseTeraBoxLink, buildProxyStreamUrl, decryptStreamToken, buildThumbnailUrl, encryptStreamToken } = require('../utils/terabox');
const { generateMasterPlaylist, fetchAndRewritePlaylist } = require('../utils/hls');
const { db, admin } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { selectActiveCookie, getSystemNdusCookie, getActiveCookies } = require('./admin');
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

// Default system cookie — no hardcoded fallback
const DEFAULT_NDUS = '';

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

const parseCache = new Map();

// Periodic cleanup of expired cache entries (every 10 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of parseCache.entries()) {
    if (now > val.expiry) {
      parseCache.delete(key);
    }
  }
}, 10 * 60 * 1000);

/**
 * Resolves a TeraBox link using a rotation pool of active cookies.
 * Automatically tracks consecutive failures and auto-expires cookies after 5 fails.
 */
async function parseWithCookieRotation(url, reqCookie = null, user = null, options = {}) {
  const cacheKey = `${url}_${reqCookie || ''}`;
  if (!options.forceRefresh) {
    const cached = parseCache.get(cacheKey);
    if (cached && Date.now() < cached.expiry) {
      console.log(`[Cache] Returning in-memory cached resolved data for key: ${cacheKey}`);
      return cached.data;
    }
  } else {
    console.log(`[Cache] Bypassing in-memory cache due to forceRefresh.`);
  }

  // If the request explicitly provides a custom cookie (e.g. user overrides via headers/body)
  if (reqCookie) {
    console.log(`[Cookies] Parsing with request-provided custom cookie`);
    const parsedData = await parseTeraBoxLink(url, reqCookie);
    const result = { parsedData, activeCookie: reqCookie };
    parseCache.set(cacheKey, { data: result, expiry: Date.now() + 3 * 60 * 60 * 1000 }); // 3 hours cache
    return result;
  }

  const allCookies = await getActiveCookies();
  // Filter by status active and sort by updatedAt ascending to execute strict Round-Robin rotation
  const activeCookies = allCookies
    .filter(c => c.status === 'active')
    .sort((a, b) => {
      const timeA = a.updatedAt?._seconds ? a.updatedAt._seconds * 1000 : new Date(a.updatedAt || 0).getTime();
      const timeB = b.updatedAt?._seconds ? b.updatedAt._seconds * 1000 : new Date(b.updatedAt || 0).getTime();
      return timeA - timeB;
    });

  if (activeCookies.length === 0) {
    console.warn("[Cookies] No active cookies found in Firestore. Attempting parsing without cookie...");
    const parsedData = await parseTeraBoxLink(url, '');
    const result = { parsedData, activeCookie: '' };
    parseCache.set(cacheKey, { data: result, expiry: Date.now() + 3 * 60 * 60 * 1000 });
    return result;
  }

  const isPremium = user && (
    user.role === 'premium' || 
    user.role === 'admin' || 
    (user.premiumPlan && user.premiumPlan.status === 'active')
  );

  let primaryPool = [];
  let secondaryPool = [];

  if (options.isPaste) {
    // ── URL se play (paste mode) ──────────────────────────────────────────────
    // ALL users (logged-in or guest): 1st preference = Premium cookies rotation.
    // If ALL premium cookies fail → fallback to Normal cookies.
    primaryPool   = activeCookies.filter(c => c.cookieType === 'premium');
    secondaryPool = activeCookies.filter(c => !c.cookieType || c.cookieType === 'normal');

    // If no premium cookies exist at all, promote normal as primary (no secondary)
    if (primaryPool.length === 0) {
      primaryPool   = secondaryPool;
      secondaryPool = [];
    }
  } else {
    // ── Saved / Viral-section video ──────────────────────────────────────────
    // Normal / Guest users  → 1st: Normal cookies → fallback: Premium cookies
    // Premium / Admin users → 1st: Premium cookies → fallback: Normal cookies
    if (isPremium) {
      primaryPool   = activeCookies.filter(c => c.cookieType === 'premium');
      secondaryPool = activeCookies.filter(c => !c.cookieType || c.cookieType === 'normal');
    } else {
      primaryPool   = activeCookies.filter(c => !c.cookieType || c.cookieType === 'normal');
      secondaryPool = activeCookies.filter(c => c.cookieType === 'premium');
    }

    // If the preferred pool is empty, promote secondary to primary
    if (primaryPool.length === 0) {
      console.warn(`[Cookies] Primary ${isPremium ? 'Premium' : 'Normal'} pool is empty. Promoting fallback pool.`);
      primaryPool   = secondaryPool;
      secondaryPool = [];
    }
  }

  if (primaryPool.length === 0) {
    console.warn(`[Cookies] No active cookies found in any pool.`);
    throw new Error(`No active cookies available. Please contact administrator.`);
  }

  const executePool = async (pool, poolName) => {
    if (pool.length === 0) throw new Error(`Empty ${poolName} pool`);
    const promises = pool.map(async (cookieObj) => {
      try {
        console.log(`[Cookies] Attempting with ${poolName} cookie: ${cookieObj.name} (id: ${cookieObj.id}, current fails: ${cookieObj.failCount})`);
        const parsedData = await parseTeraBoxLink(url, cookieObj.value);

        // Increment requestCount and successCount atomically, reset failCount
        const updates = {
          requestCount: admin.firestore.FieldValue.increment(1),
          successCount: admin.firestore.FieldValue.increment(1),
          failCount: 0,
          updatedAt: new Date()
        };
        db.collection('cookies').doc(cookieObj.id).update(updates).catch(e => {
          console.error(`[Cookies] Failed to update success stats for ${cookieObj.name}:`, e.message);
        });

        return { parsedData, activeCookie: cookieObj.value };
      } catch (err) {
        console.error(`[Cookies] ${poolName} cookie "${cookieObj.name}" failed: ${err.message}`);
        
        const errMsg = err.message.toLowerCase();
        const isCookieDead = errMsg.includes('need verify') || 
                             errMsg.includes('session expired') || 
                             errMsg.includes('400310') || 
                             errMsg.includes('4000020') || 
                             errMsg.includes('460020') || 
                             errMsg.includes('-6') || 
                             errMsg.includes('-9');

        // Fetch fresh failCount from db to prevent race conditions with reset stats
        let freshFailCount = 0;
        try {
          const freshDoc = await db.collection('cookies').doc(cookieObj.id).get();
          if (freshDoc.exists) {
            freshFailCount = freshDoc.data().failCount || 0;
          }
        } catch (readErr) {
          console.error(`[Cookies] Failed to read fresh failCount for ${cookieObj.name}:`, readErr.message);
          freshFailCount = cookieObj.failCount || 0;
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
          console.log(`[Cookies] Cookie "${cookieObj.name}" reached 10 continuous failures. Moving to expired.`);
        }
        db.collection('cookies').doc(cookieObj.id).update(updates).catch(e => {
          console.error(`[Cookies] Failed to update fail stats for ${cookieObj.name}:`, e.message);
        });

        throw err; // Must throw to let Promise.any know this attempt failed
      }
    });

    return await Promise.any(promises);
  };

  // ── Primary pool execution ─────────────────────────────────────────────────
  const primaryLabel = options.isPaste
    ? 'Premium-Pref'
    : isPremium ? 'Premium' : 'Normal';

  try {
    const result = await executePool(primaryPool, primaryLabel);
    parseCache.set(cacheKey, { data: result, expiry: Date.now() + 3 * 60 * 60 * 1000 });
    return result;
  } catch (primaryError) {
    // ── Fallback pool execution ──────────────────────────────────────────────
    if (secondaryPool.length > 0) {
      const fallbackLabel = options.isPaste
        ? 'Normal-Fallback'
        : isPremium ? 'Normal-Fallback' : 'Premium-Fallback';

      const fallbackReason = options.isPaste
        ? 'All Premium cookies failed for pasted URL.'
        : isPremium
          ? 'All Premium cookies failed for Premium user. Trying Normal pool...'
          : 'All Normal cookies failed for Normal user. Trying Premium pool...';

      console.warn(`[Cookies] ${fallbackReason}`);
      try {
        const result = await executePool(secondaryPool, fallbackLabel);
        parseCache.set(cacheKey, { data: result, expiry: Date.now() + 3 * 60 * 60 * 1000 });
        return result;
      } catch (secondaryError) {
        throw new Error(
          `All active cookies (${primaryLabel} + ${fallbackLabel} pools) failed to resolve the TeraBox link.`
        );
      }
    }

    throw new Error(`All active ${primaryLabel} cookies failed to resolve the TeraBox link.`);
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
    const { parsedData, activeCookie } = await parseWithCookieRotation(url, customCookie, req.user, { isPaste: true });
    const videoId = getVideoId(parsedData.fs_id, parsedData.shortUrl);

    // Limit check
    const limitCheck = await checkLimit(req.user, videoId);
    if (!limitCheck.allowed) {
      return res.status(403).json({ status: 'error', message: limitCheck.message });
    }

    // Build the secure streaming proxy URL (with token and filename)
    const host = req.get('host');
    const protocol = getProtocol(req);
    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, parsedData.dlink, activeCookie, parsedData.title, videoId, url);
    const hlsMasterUrl = `${protocol}://${host}/api/video/hls/master/${videoId}`;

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
        streamUrl: proxyStreamUrl,
        hlsMasterUrl: hlsMasterUrl,
        dlink: downloadLink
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
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).send('Video not found');
    }

    const videoData = doc.data();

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
  let videoId = null;

  if (req.query.token) {
    try {
      const decrypted = decryptStreamToken(req.query.token);
      const parsed = JSON.parse(decrypted);
      dlink = parsed.dlink;
      ndus = parsed.ndus || ndus;
      rawUrl = parsed.rawUrl;
      videoId = parsed.videoId;

      // On-the-fly resolution from Raw URL if dlink is not present in token
      if (!dlink && rawUrl) {
        let cachedDlink = null;
        let cachedCookie = null;

        if (videoId) {
          try {
            const videoDoc = await db.collection('videos').doc(videoId).get();
            if (videoDoc.exists) {
              const videoData = videoDoc.data();
              const resolvedAt = videoData.resolvedAt?._seconds 
                ? new Date(videoData.resolvedAt._seconds * 1000) 
                : videoData.resolvedAt 
                  ? new Date(videoData.resolvedAt) 
                  : null;
              const cacheAge = resolvedAt ? (Date.now() - resolvedAt.getTime()) : null;
              const isCacheValid = cacheAge !== null && cacheAge < 3 * 60 * 60 * 1000;

              if (isCacheValid && videoData.dlink) {
                console.log(`[Video Proxy Cache] Hit Firestore cache for video ${videoId}`);
                cachedDlink = videoData.dlink;
                cachedCookie = videoData.activeCookie || ndus;
              }
            }
          } catch (dbErr) {
            console.error(`[Video Proxy Cache] Failed to check database cache:`, dbErr.message);
          }
        }

        if (cachedDlink) {
          dlink = cachedDlink;
          ndus = cachedCookie;
        } else {
          console.log(`[Video Proxy] Resolving raw URL on-the-fly: ${rawUrl}`);
          const resolved = await parseWithCookieRotation(rawUrl, ndus, req.user);
          dlink = resolved.parsedData.dlink;
          ndus = resolved.activeCookie || ndus;

          // Asynchronously update Firestore database cache
          if (videoId) {
            db.collection('videos').doc(videoId).update({
              dlink: dlink,
              activeCookie: ndus,
              uk: resolved.parsedData.uk || "",
              shareid: resolved.parsedData.shareid || "",
              sign: resolved.parsedData.sign || "",
              timestamp: resolved.parsedData.timestamp || "",
              resolvedAt: new Date()
            }).catch(e => console.error('[Video Proxy] Failed to update resolved cache:', e.message));
          }
        }
      }
    } catch (err) {
      console.error('[Video Proxy] Token decryption/resolution failed:', err.message);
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

    const startProxy = (targetUrl, redirectCount = 0, isRetry = false) => {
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
          console.warn(`[Video Proxy] Intercepted stream failure (Reason: ${reasonMsg}, Status: ${statusCode}). Attempting transparent re-resolution of raw URL...`);
          currentProxyReq.destroy();

          parseWithCookieRotation(rawUrl, null, req.user, { forceRefresh: true })
            .then((resolved) => {
              const freshDlink = resolved.parsedData.dlink;
              const freshCookie = resolved.activeCookie || ndus;

              console.log(`[Video Proxy] Successfully re-resolved. Retrying proxy stream...`);

              // Asynchronously update Firestore database cache
              if (videoId) {
                db.collection('videos').doc(videoId).update({
                  dlink: freshDlink,
                  activeCookie: freshCookie,
                  uk: resolved.parsedData.uk || "",
                  shareid: resolved.parsedData.shareid || "",
                  sign: resolved.parsedData.sign || "",
                  timestamp: resolved.parsedData.timestamp || "",
                  resolvedAt: new Date()
                }).catch(e => console.error('[Video Proxy] Failed to update resolved cache on retry:', e.message));
              }

              // Update headers with fresh cookie
              if (freshCookie) {
                headers['Cookie'] = `ndus=${freshCookie}; lang=en;`;
              }

              startProxy(freshDlink, 0, true);
            })
            .catch((err) => {
              console.error(`[Video Proxy] Re-resolution fallback failed:`, err.message);
              if (!res.headersSent) {
                res.status(statusCode).send(`Stream proxy error: ${statusCode} (fallback failed: ${err.message})`);
              }
            });
        };

        // Intercept play link expiry/failure (e.g. 403, 410) and fallback dynamically to re-resolving rawUrl
        if (proxyRes.statusCode >= 400 && rawUrl && !isRetry) {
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
          return startProxy(nextUrl, redirectCount + 1, isRetry);
        }

        // Intercept fake 200 OK responses with JSON error payload
        if (proxyRes.statusCode === 200 || proxyRes.statusCode === 206) {
          let dataHandled = false;

          const onData = (chunk) => {
            if (dataHandled) return;
            dataHandled = true;
            proxyRes.off('end', onEnd);

            const str = chunk.toString('utf8', 0, 500);
            if (str.includes('"errno"') && (str.includes('need verify') || str.includes('400310') || str.includes('460020'))) {
              console.warn(`[Video Proxy] Detected TeraBox error JSON inside ${proxyRes.statusCode} response stream:`, str);
              if (rawUrl && !isRetry) {
                triggerFallback(503, "TeraBox verification required JSON error");
              } else {
                currentProxyReq.destroy();
                if (!res.headersSent) {
                  res.status(503).send("Stream proxy error: TeraBox verification required");
                }
              }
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
        
        // Handle connection error fallback
        if (rawUrl && !isRetry) {
          console.log(`[Video Proxy] Stream connection failed. Attempting transparent re-resolution...`);
          currentProxyReq.destroy();

          parseWithCookieRotation(rawUrl, null, req.user, { forceRefresh: true })
            .then((resolved) => {
              const freshDlink = resolved.parsedData.dlink;
              const freshCookie = resolved.activeCookie || ndus;

              if (videoId) {
                db.collection('videos').doc(videoId).update({
                  dlink: freshDlink,
                  activeCookie: freshCookie,
                  uk: resolved.parsedData.uk || "",
                  shareid: resolved.parsedData.shareid || "",
                  sign: resolved.parsedData.sign || "",
                  timestamp: resolved.parsedData.timestamp || "",
                  resolvedAt: new Date()
                }).catch(e => console.error('[Video Proxy] Failed to update resolved cache on retry:', e.message));
              }

              if (freshCookie) {
                headers['Cookie'] = `ndus=${freshCookie}; lang=en;`;
              }

              startProxy(freshDlink, 0, true);
            })
            .catch((err) => {
              console.error(`[Video Proxy] Fallback failed on connection error:`, err.message);
              if (!res.headersSent) {
                res.status(500).send(`Stream proxy error: ${error.message} (fallback failed: ${err.message})`);
              }
            });
          return;
        }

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
  const { videoId, title, size, rawUrl, shortUrl, fs_id, thumbnail } = req.body;
  if (!videoId) return res.status(400).json({ status: 'error', message: 'videoId is required' });

  try {
    const videoRef = db.collection('videos').doc(videoId);
    const videoDoc = await videoRef.get();
    
    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const permanentThumbnailUrl = thumbnail || `${protocol}://${host}/api/video/thumbnail/${videoId}`;

    let earnedCoin = false;
    let newCoinCount = null;

    if (!videoDoc.exists) {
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
        viewsCount: Math.floor(Math.random() * 2500) + 500,
        downloadsCount: 0,
        likesCount: 0,
        isFeatured: false,
        isNew: false,
        addedBy: (req.user && req.user.uid !== 'guest') ? req.user.uid : null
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
      const videoData = videoDoc.data();
      const currentViews = videoData.viewsCount || 0;
      const updates = { viewsCount: currentViews + 1 };
      
      if (thumbnail && (!videoData.thumbnail || videoData.thumbnail.includes('/api/video/thumbnail/') || videoData.thumbnail.includes('picsum.photos'))) {
        updates.thumbnail = thumbnail;
      }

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
    }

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

    // Increment limit usage on successful stream track
    await incrementLimit(req.user, videoId);

    let updatedLimitUsage = null;
    if (req.user && req.user.uid !== 'guest') {
      const userDoc = await db.collection('users').doc(req.user.uid).get();
      if (userDoc.exists) {
        updatedLimitUsage = userDoc.data().limitUsage || null;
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
    const limitCheck = await checkLimit(req.user, videoId);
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
        viewsCount: Math.floor(Math.random() * 2500) + 500,
        downloadsCount: 1,
        likesCount: 0,
        isFeatured: false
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
      await videoRef.update(updates);
      videoData.downloadsCount = currentDownloads + 1;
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
    await incrementLimit(req.user, videoId);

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
// Fetch video info from the system and generate a streaming URL using the Raw URL directly (bypassing DB cached link)
router.get('/details', checkAuth(false), async (req, res) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ status: 'error', message: 'id is required' });

  try {
    // Limit check
    const limitCheck = await checkLimit(req.user, id);
    if (!limitCheck.allowed) {
      return res.status(403).json({ status: 'error', message: limitCheck.message });
    }

    const docRef = db.collection('videos').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Video details not found' });
    }

    const videoData = doc.data();
    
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
    const systemNdus = await selectActiveCookie(req.user, { isPaste: false });
    const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || '';

    // Generate the stream proxy URL. Check if cached dlink is valid first for instant start
    const rawUrl = videoData.rawUrl || videoData.shortUrl;
    const resolvedAt = videoData.resolvedAt?._seconds 
      ? new Date(videoData.resolvedAt._seconds * 1000) 
      : videoData.resolvedAt 
        ? new Date(videoData.resolvedAt) 
        : null;
    const cacheAge = resolvedAt ? (Date.now() - resolvedAt.getTime()) : null;
    const isCacheValid = cacheAge !== null && cacheAge < 3 * 60 * 60 * 1000;

    let proxyStreamUrl;
    if (isCacheValid && videoData.dlink) {
      console.log(`[Details API] Database cache is valid. Using cached dlink for instant play.`);
      proxyStreamUrl = buildProxyStreamUrl(protocol, host, videoData.dlink, videoData.activeCookie || activeNdus, videoData.title, id, rawUrl);
    } else {
      console.log(`[Details API] Database cache is expired or missing. Using rawUrl fallback.`);
      proxyStreamUrl = buildProxyStreamUrl(protocol, host, rawUrl, activeNdus, videoData.title, id);
    }
    const hlsMasterUrl = `${protocol}://${host}/api/video/hls/master/${id}`;

    // Return the dynamically generated video details immediately
    const runtimeVideoData = {
      ...videoData,
      thumbnail: videoData.thumbnail || buildThumbnailUrl(protocol, host, id),
      streamUrl: proxyStreamUrl,
      hlsMasterUrl: hlsMasterUrl,
      dlink: "", // no database cached direct link returned
      activeCookie: activeNdus,
      uk: "",
      shareid: "",
      sign: "",
      timestamp: ""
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

    // Instantly update status of the video to hidden
    await videoRef.update({ status: 'hidden' });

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

// 6. GET /api/video/search
// Search public cached videos with pagination
router.get('/search', checkAuth(false), async (req, res) => {
  const { query, order, limit = 30, lastKey } = req.query;
  const limitVal = parseInt(limit) || 30;

  try {
    let list = [];
    let nextLastKey = null;

    if (query && query.trim()) {
      // For text query, pull a larger batch and filter in-memory since Firestore doesn't support full-text search
      const snapshot = await db.collection('videos')
        .orderBy('parsedAt', 'desc')
        .limit(300)
        .get();

      snapshot.forEach(doc => {
        list.push(doc.data());
      });

      const q = query.toLowerCase().trim();
      list = list.filter(v => (v.title || '').toLowerCase().includes(q));
      list = list.filter(v => v.status !== 'hidden');

      if (order === 'viewsCount') {
        list.sort((a, b) => (b.viewsCount || 0) - (a.viewsCount || 0));
      } else if (order === 'trending') {
        const now = Date.now();
        list.forEach(v => {
          const ageHours = (now - getParsedAtMs(v.parsedAt)) / (3600 * 1000);
          v.trendingScore = (v.viewsCount || 0) / Math.pow(ageHours + 2, 1.2);
        });
        list.sort((a, b) => (b.trendingScore || 0) - (a.trendingScore || 0));
      } else if (order === 'forYou') {
        list.forEach(v => {
          let hash = 0;
          for (let i = 0; i < (v.id || '').length; i++) {
             hash = ((hash << 5) - hash) + v.id.charCodeAt(i);
             hash |= 0;
          }
          const currentHour = Math.floor(Date.now() / (1000 * 60 * 60));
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
        // Fetch top 500 videos by viewsCount to find actual trending content
        const snapshot = await db.collection('videos')
          .orderBy('viewsCount', 'desc')
          .limit(500)
          .get();

        snapshot.forEach(doc => {
          list.push(doc.data());
        });

        // Filter hidden
        list = list.filter(v => v.status !== 'hidden');

        // Trending = views gained in a time window
        // Videos added recently get a boost multiplier based on how recent they are
        const now = Date.now();
        const DAY_MS = 24 * 60 * 60 * 1000;

        list.forEach(v => {
          const ageMs = now - getParsedAtMs(v.parsedAt);
          const ageDays = ageMs / DAY_MS;
          const views = v.viewsCount || 0;

          // Time-window boost: videos within 7 days get 3x, 30 days get 2x, 90 days get 1.5x, older get 1x
          let timeBoost = 1.0;
          if (ageDays <= 7) timeBoost = 3.0;
          else if (ageDays <= 30) timeBoost = 2.0;
          else if (ageDays <= 90) timeBoost = 1.5;

          // trendingScore = views * timeBoost (old videos with very high views can still trend)
          v.trendingScore = views * timeBoost;
        });

        // Sort by trendingScore descending
        list.sort((a, b) => (b.trendingScore || 0) - (a.trendingScore || 0));


        // Paginate in-memory using lastKey (document id)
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
        // Query the last 200 videos to compute personal/featured scores
        const snapshot = await db.collection('videos')
          .orderBy('parsedAt', 'desc')
          .limit(200)
          .get();

        snapshot.forEach(doc => {
          list.push(doc.data());
        });

        // Filter hidden
        list = list.filter(v => v.status !== 'hidden');

        // Compute forYou scores
        list.forEach(v => {
          let hash = 0;
          for (let i = 0; i < (v.id || '').length; i++) {
             hash = ((hash << 5) - hash) + v.id.charCodeAt(i);
             hash |= 0;
          }
          const currentHour = Math.floor(Date.now() / (1000 * 60 * 60));
          v.forYouScore = Math.abs(hash * currentHour) % 10000;
        });

        // Sort by forYouScore descending
        list.sort((a, b) => (b.forYouScore || 0) - (a.forYouScore || 0));

        // Paginate in-memory using lastKey (document id)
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
        // Efficient cursor pagination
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

        // Fetch a bit extra in case some are hidden
        const fetchLimit = limitVal + 5;
        queryRef = queryRef.limit(fetchLimit);

        const snapshot = await queryRef.get();
        snapshot.forEach(doc => {
          list.push(doc.data());
        });

        // Filter hidden ones
        list = list.filter(v => v.status !== 'hidden');
        list = list.slice(0, limitVal);

        if (list.length >= limitVal) {
          nextLastKey = list[list.length - 1].id;
        }
      }
    }

    const host = req.get('host');
    const protocol = getProtocol(req);
    const systemNdus = await selectActiveCookie(req.user, { isPaste: false });
    const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || '';

    list = list.map(v => {
      const resolvedAt = v.resolvedAt?._seconds 
        ? new Date(v.resolvedAt._seconds * 1000) 
        : v.resolvedAt 
          ? new Date(v.resolvedAt) 
          : null;
      const cacheAge = resolvedAt ? (Date.now() - resolvedAt.getTime()) : null;
      const isCacheValid = cacheAge !== null && cacheAge < 3 * 60 * 60 * 1000;
      
      let streamUrl = "";
      if (isCacheValid && v.dlink) {
        streamUrl = buildProxyStreamUrl(protocol, host, v.dlink, v.activeCookie || activeNdus, v.title, v.id, v.rawUrl || v.shortUrl);
      } else {
        streamUrl = buildProxyStreamUrl(protocol, host, v.rawUrl || v.shortUrl, activeNdus, v.title, v.id);
      }

      return {
        ...v,
        thumbnail: v.thumbnail || buildThumbnailUrl(protocol, host, v.id),
        streamUrl
      };
    });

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

  // 1. Try checking Firestore database cache first if videoId is provided and forceRefresh is not requested
  if (videoId && !forceRefresh) {
    try {
      const videoDoc = await db.collection('videos').doc(videoId).get();
      if (videoDoc.exists) {
        const videoData = videoDoc.data();
        const resolvedAt = videoData.resolvedAt?._seconds 
          ? new Date(videoData.resolvedAt._seconds * 1000) 
          : videoData.resolvedAt 
            ? new Date(videoData.resolvedAt) 
            : null;
        const cacheAge = resolvedAt ? (Date.now() - resolvedAt.getTime()) : null;
        const isCacheValid = cacheAge !== null && cacheAge < 3 * 60 * 60 * 1000;

        if (isCacheValid && videoData.dlink) {
          console.log(`[Resolve Internal Cache] Hit Firestore cache for video ${videoId}`);
          return res.json({
            status: 'success',
            dlink: videoData.dlink,
            activeCookie: videoData.activeCookie || ''
          });
        }
      }
    } catch (dbErr) {
      console.error(`[Resolve Internal Cache] Failed to check Firestore cache for video ${videoId}:`, dbErr.message);
    }
  }

  try {
    const { parsedData, activeCookie } = await parseWithCookieRotation(url, null, null, { forceRefresh });
    
    // 2. Cache the resolved result in Firestore database (asynchronously in background)
    if (videoId) {
      const updatePayload = {
        dlink: parsedData.dlink,
        activeCookie: activeCookie,
        uk: parsedData.uk || "",
        shareid: parsedData.shareid || "",
        sign: parsedData.sign || "",
        timestamp: parsedData.timestamp || "",
        resolvedAt: new Date()
      };
      db.collection('videos').doc(videoId).update(updatePayload).catch(e => {
        console.error(`[Resolve Internal Cache] Failed to save resolved cache in Firestore:`, e.message);
      });
    }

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
    const systemNdus = await selectActiveCookie(req.user, { isPaste: false });
    const activeNdus = req.headers['x-terabox-cookie'] || systemNdus || DEFAULT_NDUS || '';

    // Check Firestore cache before resolving
    const isCustomCookie = !!req.headers['x-terabox-cookie'];
    let freshParsed;
    let activeCookie = activeNdus;

    const resolvedAt = videoData.resolvedAt?._seconds 
      ? new Date(videoData.resolvedAt._seconds * 1000) 
      : videoData.resolvedAt 
        ? new Date(videoData.resolvedAt) 
        : null;
    const cacheAge = resolvedAt ? (Date.now() - resolvedAt.getTime()) : null;
    const isCacheValid = cacheAge !== null && cacheAge < 3 * 60 * 60 * 1000;

    if (!isCustomCookie && isCacheValid && videoData.dlink && videoData.activeCookie) {
      console.log(`[HLS Playlist Cache] Hit Firestore cache for video ${id}`);
      activeCookie = videoData.activeCookie;
      freshParsed = {
        title: videoData.title,
        size: videoData.size,
        thumbnail: videoData.thumbnail,
        dlink: videoData.dlink,
        shortUrl: videoData.shortUrl,
        fs_id: videoData.fs_id,
        jsToken: videoData.jsToken || "",
        logid: videoData.logid || "",
        shareid: videoData.shareid || "",
        uk: videoData.uk || "",
        sign: videoData.sign || "",
        timestamp: videoData.timestamp || ""
      };
    } else {
      console.log(`[HLS Playlist] Cache miss or custom cookie. Resolving fresh link...`);
      const resolved = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, activeNdus);
      freshParsed = resolved.parsedData;
      activeCookie = resolved.activeCookie;

      // Update cache in Firestore asynchronously in background (only if no custom cookie is used)
      if (!isCustomCookie) {
        const updatePayload = {
          dlink: freshParsed.dlink,
          activeCookie: activeCookie,
          uk: freshParsed.uk || "",
          shareid: freshParsed.shareid || "",
          sign: freshParsed.sign || "",
          timestamp: freshParsed.timestamp || "",
          resolvedAt: new Date()
        };
        db.collection('videos').doc(id).update(updatePayload).catch(e => {
          console.error(`[HLS Playlist Cache] Failed to save resolved cache in Firestore:`, e.message);
        });
      }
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
      const docRef = db.collection('videos').doc(id);
      const videoDoc = await docRef.get();
      if (videoDoc.exists) {
        const videoData = videoDoc.data();
        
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

router.parseWithCookieRotation = parseWithCookieRotation;

module.exports = router;
