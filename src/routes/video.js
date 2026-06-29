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
const { checkAuth, updateUserCache } = require('../middleware/auth');
const { selectActiveCookie, getSystemNdusCookie, getActiveCookies, selectCookieForUser, getCookiesByTier, clearCookieCache, incrementGlobalStats } = require('./admin');
const { fileExistsInR2, uploadFromUrlToR2, getFileStreamFromR2, getR2PublicUrl } = require('../utils/r2');
const { checkLimit, incrementLimit } = require('../utils/limits');
const diskwala = require('../utils/diskwala');

// ─── Server-level result caches (reduces repeated expensive Firestore reads) ───
// Trending cache — 100-doc fetch, valid for 24 hours (refreshes once a day)
let _trendingCache = null;
let _trendingCacheTs = 0;
const TRENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (1 day)

// ForYou cache — 200-doc fetch, valid for 10 minutes
let _forYouCache = null;
let _forYouCacheTs = 0;
const FOR_YOU_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** Invalidate both listing caches (call after video add/hide/update). */
function clearVideoListCache() {
  _trendingCache = null;
  _trendingCacheTs = 0;
  _forYouCache = null;
  _forYouCacheTs = 0;
  console.log('[VideoCache] Trending + ForYou caches cleared.');
}
module.exports = module.exports || {};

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

/**
 * Helper to get the correct Referer header based on the target URL domain.
 */
function getRefererForUrl(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    const hostname = parsed.hostname;
    if (hostname.includes('diskwala.com') || hostname.includes('diskwala')) {
      return 'https://www.diskwala.com/';
    }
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
 * Record a stream/cookie failure in Firestore.
 * ⚡ OPTIMIZATION: Looks up cookie from in-memory cache (no Firestore read)
 * and does a direct doc(id).update() instead of an expensive .where() collection scan.
 */
async function recordCookieFailure(ndusValue) {
  if (!ndusValue) return;
  try {
    // Use cached cookie list — getActiveCookies() already imported at top of file,
    // returns from in-memory cache if cache is warm (no Firestore read)
    const allCookies = await getActiveCookies();
    const cookie = allCookies.find(c => c.value === ndusValue);

    if (!cookie) {
      console.warn(`[Cookies] No cookie matching value found in cache to record stream failure.`);
      return;
    }
    if (cookie.status !== 'active') return;

    const cachedFailCount = cookie.failCount || 0;
    const newFailCount = cachedFailCount + 1;
    const updates = {
      unsuccessCount: admin.firestore.FieldValue.increment(1),
      failCount: newFailCount,
      updatedAt: new Date()
    };
    if (newFailCount >= 10) {
      updates.status = 'expired';
      console.log(`[Cookies] Cookie "${cookie.name || cookie.id}" reached 10 stream failures. Expiring...`);
    }
    // Direct doc update by ID — no collection scan needed
    await db.collection('cookies').doc(cookie.id).update(updates);
    clearCookieCache();
    console.log(`[Cookies] Stream failure recorded for "${cookie.name || cookie.id}" (failCount: ${newFailCount})`);
  } catch (err) {
    console.error(`[Cookies] Failed to record stream failure:`, err.message);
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
  const activeCookies = allCookies.filter(c => c.status === 'active');

  if (activeCookies.length === 0) {
    console.warn("[Cookies] No active cookies found in Firestore. Attempting parsing without cookie...");
    const parsedData = await parseTeraBoxLink(url, '', options);
    return { parsedData, activeCookie: '' };
  }

  // ── Fisher-Yates shuffle for true random rotation across servers ──────────
  function shufflePool(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  const isPremiumCookie = (c) => {
    if (!c) return false;
    if (c.isPremium === true || c.premium === true) return true;
    const tierVal = String(c.tier || c.cookieType || c.type || c.cookie_type || '').trim().toLowerCase();
    if (tierVal === 'premium') return true;
    const nameVal = String(c.name || c.serverName || '').trim().toLowerCase();
    return nameVal.includes('premium');
  };

  // ── Build candidate pools: ALL premium cookies shuffled → then normal cookies shuffled ──
  // Premium cookies are ALWAYS tried first (with true random rotation among them).
  // Normal cookies serve as fallback ONLY when every premium cookie has failed.
  const premiumPool = shufflePool(activeCookies.filter(isPremiumCookie));
  const normalPool  = shufflePool(activeCookies.filter(c => !isPremiumCookie(c)));

  let candidates = [...premiumPool, ...normalPool];

  // skipCookie: exclude the currently-slow cookie so user gets a fresh different server
  if (options.skipCookie) {
    console.log(`[Cookies] Skipping cookie: "${options.skipCookie.substring(0, 15)}..."`);
    const filtered = candidates.filter(c => c.value !== options.skipCookie);
    if (filtered.length > 0) candidates = filtered;
  }

  const premiumCandidates = candidates.filter(isPremiumCookie);
  const normalCandidates  = candidates.filter(c => !isPremiumCookie(c));

  let lastError = new Error("No active cookies succeeded to parse the link.");

  // ── Shared helpers ─────────────────────────────────────────────────────────
  const tryCookie = async (selectedCookie, label) => {
    const isPremium = isPremiumCookie(selectedCookie);
    const srvName   = selectedCookie.serverName || selectedCookie.name || 'Server 01';
    console.log(`[Cookies] ${label} | ${isPremium ? 'PREMIUM' : 'normal'} | cookie "${selectedCookie.name}" | server "${srvName}" | fails: ${selectedCookie.failCount || 0}`);

    const parsedData = await parseTeraBoxLink(url, selectedCookie.value, options);

    // Non-blocking success update
    db.collection('cookies').doc(selectedCookie.id).update({
      requestCount: admin.firestore.FieldValue.increment(1),
      successCount: admin.firestore.FieldValue.increment(1),
      failCount: 0,
      updatedAt: new Date()
    }).then(() => clearCookieCache())
      .catch(e => console.error(`[Cookies] Success update failed for "${selectedCookie.name}":`, e.message));

    return {
      parsedData,
      activeCookie: selectedCookie.value,
      activeCookieServerName: srvName
    };
  };

  const recordFailure = (selectedCookie, err) => {
    lastError = err;
    console.error(`[Cookies] Cookie "${selectedCookie.name}" failed: ${err.message}`);

    // Non-blocking failure stats update.
    // ⚡ OPTIMIZATION: Use locally cached failCount (from getActiveCookies cache) instead of
    // a fresh .get() read — saves 1 Firestore read per cookie failure.
    (async () => {
      try {
        const cachedFailCount = selectedCookie.failCount || 0;
        const newFailCount = cachedFailCount + 1;
        const updates = {
          requestCount: admin.firestore.FieldValue.increment(1),
          unsuccessCount: admin.firestore.FieldValue.increment(1),
          failCount: newFailCount,
          updatedAt: new Date()
        };
        if (newFailCount >= 10) {
          updates.status = 'expired';
          console.log(`[Cookies] Cookie "${selectedCookie.name}" reached 10 failures (cached count). Marking expired.`);
        }
        await db.collection('cookies').doc(selectedCookie.id).update(updates);
        clearCookieCache();
      } catch (e) {
        console.error(`[Cookies] Failed to record failure for "${selectedCookie.name}":`, e.message);
      }
    })();
  };

  // ── Phase 1: Parallel Race — 2 random premium cookies simultaneously ───────
  // Both race at the same time; first to succeed wins. This halves latency when
  // one server is slow or overloaded. Losers' failures are tracked asynchronously.
  if (premiumCandidates.length >= 2) {
    const [racerA, racerB] = premiumCandidates.slice(0, 2);
    console.log(`[Cookies] ⚡ Parallel race: "${racerA.name}" vs "${racerB.name}"`);

    try {
      const winner = await Promise.any([
        tryCookie(racerA, 'Race-A [parallel]'),
        tryCookie(racerB, 'Race-B [parallel]')
      ]);
      console.log(`[Cookies] ✅ Parallel race winner: server "${winner.activeCookieServerName}"`);
      return winner;
    } catch (aggErr) {
      // AggregateError — both racers failed, record both failures
      const errs = aggErr.errors || [];
      console.warn(`[Cookies] Both parallel racers failed. Errors: ${errs.map(e => e?.message).join(' | ')}`);
      recordFailure(racerA, errs[0] || new Error('Parallel race failed'));
      recordFailure(racerB, errs[1] || new Error('Parallel race failed'));
    }
  }

  // ── Phase 1b: Single premium cookie (if only 1 available, or both above failed) ──
  // Skip the first 2 (already raced), try remaining premium cookies sequentially
  const remainingPremium = premiumCandidates.slice(premiumCandidates.length >= 2 ? 2 : 0);
  const maxRemainingAttempts = Math.min(remainingPremium.length, 3);
  for (let i = 0; i < maxRemainingAttempts; i++) {
    try {
      return await tryCookie(remainingPremium[i], `Premium sequential [${i + 1}/${maxRemainingAttempts}]`);
    } catch (err) {
      recordFailure(remainingPremium[i], err);
    }
  }

  // ── Phase 2: All premium cookies failed → fallback to normal cookies ───────
  if (normalCandidates.length > 0) {
    console.warn(`[Cookies] All premium cookies failed. Trying normal fallback cookies (${normalCandidates.length} available)...`);
    const maxNormalAttempts = Math.min(normalCandidates.length, 3);
    for (let i = 0; i < maxNormalAttempts; i++) {
      try {
        return await tryCookie(normalCandidates[i], `Normal fallback [${i + 1}/${maxNormalAttempts}]`);
      } catch (err) {
        recordFailure(normalCandidates[i], err);
      }
    }
  }

  // All cookies exhausted — throw the last error
  throw lastError;
}

// 1. POST /api/video/parse
// Parses a TeraBox share link
router.post('/parse', checkAuth(false), async (req, res) => {
  const { url, ndus: userNdus } = req.body;
  
  if (!url) {
    return res.status(400).json({ status: 'error', message: 'Share URL is required.' });
  }

  // ⚡ DISKWALA UNIFIED SUPPORT
  if (diskwala.isDiskwalaUrl(url)) {
    try {
      const host = req.get('host');
      const protocol = getProtocol(req);
      const parsed = await diskwala.parseDiskwalaUrl(url, protocol, host);
      const vId = parsed.videoId;
      return res.json({
        status: 'success',
        data: {
          id: vId,
          videoId: vId,
          fs_id: vId,
          shortUrl: vId,
          rawUrl: url,
          title: parsed.title,
          size: parsed.sizeFormatted || String(parsed.size),
          sizeFormatted: parsed.sizeFormatted,
          thumbnail: parsed.thumbnail,
          dlink: parsed.streamUrl,
          streamUrl: parsed.streamUrl,
          fastStreamUrl: parsed.fastStreamUrl,
          downloadUrl: parsed.streamUrl,
          proxyUrl: parsed.streamUrl,
          resolutions: parsed.resolutions,
          provider: 'diskwala'
        }
      });
    } catch (err) {
      return res.status(500).json({ status: 'error', message: err.message || 'Failed to parse Diskwala link' });
    }
  }

  const customCookie = userNdus || req.headers['x-terabox-cookie'] || null;

  try {
    const workerUrl = selectWorkerUrl();
    const { parsedData, activeCookie, activeCookieServerName } = await parseWithCookieRotation(url, customCookie, req.user, { isPaste: true, workerUrl });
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
        dlink: parsedData.dlink || downloadLink,
        activeCookie: activeCookie,
        activeCookieServerName: activeCookieServerName || "Server 01"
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
        const customCookie = req.headers['x-terabox-cookie'] || null;
        const resolved = await parseWithCookieRotation(rawUrl, customCookie, req.user);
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
      const doc = await db.collection('videos').doc(videoId).get();
      if (doc.exists) {
        const data = doc.data();
        rawUrl = data.rawUrl || data.shortUrl || null;
        console.log(`[Video Proxy] Pre-loaded rawUrl from Firestore videos collection: ${rawUrl}`);
      }
    } catch (dbErr) {
      console.error(`[Video Proxy] Failed to fetch rawUrl from DB for videoId ${videoId}:`, dbErr.message);
    }
  }

  if (!dlink) {
    return res.status(400).send('Url or token query parameter is required');
  }

  const clientRange = req.headers.get ? req.headers.get('Range') : req.headers['range'];
  
  const isDiskwala = dlink.includes('diskwala.com') || dlink.includes('diskwala');
  const refererUrl = getRefererForUrl(dlink);
  const headers = {
    'User-Agent': isDiskwala 
      ? 'Mozilla/5.0 (Linux; Android 13; SM-G998B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Mobile Safari/537.36'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Connection': 'keep-alive',
    'Referer': refererUrl
  };
  if (isDiskwala) {
    headers['Origin'] = 'https://www.diskwala.com';
  } else {
    headers['Sec-Ch-Ua'] = '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"';
    headers['Sec-Ch-Ua-Mobile'] = '?0';
    headers['Sec-Ch-Ua-Platform'] = '"Windows"';
    headers['Sec-Fetch-Dest'] = 'video';
    headers['Sec-Fetch-Mode'] = 'no-cors';
    headers['Sec-Fetch-Site'] = 'cross-site';
  }

  if (ndus) {
    headers['Cookie'] = `ndus=${ndus}; lang=en;`;
  }
  const isDownload = req.query.download === 'true';
  const MAX_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB progressive chunks (prevents TeraBox throttling)
  let cappedRange = null;

  if (clientRange) {
    if (isDownload) {
      cappedRange = clientRange;
    } else {
      const m = clientRange.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const seekStart = parseInt(m[1]);
        const seekEndRaw = m[2] ? parseInt(m[2]) : null;

        // Pass-through metadata probe requests (< 64KB) uncapped
        const isProbe = seekEndRaw !== null && (seekEndRaw - seekStart) < 65536;
        if (isProbe) {
          cappedRange = clientRange;
        } else {
          let seekEnd = seekEndRaw;
          if (seekEnd === null || (seekEnd - seekStart + 1) > MAX_CHUNK_SIZE) {
            seekEnd = seekStart + MAX_CHUNK_SIZE - 1;
          }
          cappedRange = `bytes=${seekStart}-${seekEnd}`;
        }
      } else {
        cappedRange = clientRange;
      }
    }
  } else {
    if (isDownload) {
      cappedRange = null;
    } else {
      // Start fast progressive streaming with the first 8 MB chunk
      cappedRange = `bytes=0-${MAX_CHUNK_SIZE - 1}`;
    }
  }

  if (cappedRange) {
    headers['Range'] = cappedRange;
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
        viewsCount: Math.floor(Math.random() * 10) + 1, // Random 1-10 on first play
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
        const currentCoins = req.user.coins || 0;
        newCoinCount = currentCoins + 1;
        req.user.coins = newCoinCount;
        const userRef = db.collection('users').doc(req.user.uid);
        await userRef.update({
          coins: newCoinCount,
          coinHistory: admin.firestore.FieldValue.arrayUnion({
            type: 'earn_video',
            amount: 1,
            videoTitle: title || 'New TeraBox Video',
            timestamp: new Date()
          })
        });
        updateUserCache(req.user.uid, { coins: newCoinCount });
        earnedCoin = true;
        console.log(`[Video Play] Awarded 1 coin to user ${req.user.uid} for first play of new video ${videoId}. New balance: ${newCoinCount} coins.`);
      }
    } else {
      // Increment views count by random 1-10 each play — looks organic
      const videoData = videoDoc.data();
      const viewsIncrement = Math.floor(Math.random() * 10) + 1;
      const updates = { viewsCount: admin.firestore.FieldValue.increment(viewsIncrement) };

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
            const currentCoins = req.user.coins || 0;
            newCoinCount = currentCoins + 1;
            req.user.coins = newCoinCount;
            const userRef = db.collection('users').doc(req.user.uid);
            await userRef.update({
              coins: newCoinCount,
              coinHistory: admin.firestore.FieldValue.arrayUnion({
                type: 'earn_video',
                amount: 1,
                videoTitle: videoData.title || 'New TeraBox Video',
                timestamp: new Date()
              })
            });
            updateUserCache(req.user.uid, { coins: newCoinCount });
            earnedCoin = true;
            console.log(`[Video Play] Awarded 1 coin to user ${req.user.uid} for first watch of new video ${videoId}.`);
          }
        }
      }
      await videoRef.update(updates);
    }

    // If user is logged in (not guest), save/update history + stats
    let updatedLimitUsage = null;
    if (req.user && req.user.uid !== 'guest') {
      const historyId = `${req.user.uid}_${videoId}`;
      const historyRef = db.collection('history').doc(historyId);

      // Write history (merge so progress isn't reset if it already exists)
      await historyRef.set({
        id: historyId,
        uid: req.user.uid,
        videoId,
        watchedAt: new Date(),
        progress: 0,
        duration: 0
      }, { merge: true });

      // ⚡ OPTIMIZATION: Zero user reads! Update stats in memory and DB directly.
      const userRef = db.collection('users').doc(req.user.uid);
      const stats = req.user.stats || { streamsCount: 0, downloadsCount: 0 };
      stats.streamsCount += 1;
      req.user.stats = stats;
      await userRef.update({ stats });
      updateUserCache(req.user.uid, { stats });
      updatedLimitUsage = req.user.limitUsage || null;
    }

    // Increment limit usage on successful stream track
    await incrementLimit(req.user, videoId, req.ip);
    // Update aggregated stats doc (non-blocking — keeps admin stats/global accurate)
    incrementGlobalStats({ streams: 1 });

    // Re-read limitUsage from incrementLimit's updated cache (user object is already updated in memory)
    if (req.user && req.user.uid !== 'guest' && req.user.limitUsage) {
      updatedLimitUsage = req.user.limitUsage;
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
    if (uid !== 'guest' && req.user) {
      const userRef = db.collection('users').doc(uid);
      const stats = req.user.stats || { streamsCount: 0, downloadsCount: 0 };
      stats.downloadsCount += 1;
      req.user.stats = stats;
      await userRef.update({ stats });
      updateUserCache(uid, { stats });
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
    // Update aggregated stats doc (non-blocking)
    incrementGlobalStats({ downloads: 1 });

    let updatedLimitUsage = null;
    if (req.user && req.user.uid !== 'guest') {
      updatedLimitUsage = req.user.limitUsage || null;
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
  const { id, forceRefresh, skipCookie } = req.query;
  if (!id) return res.status(400).json({ status: 'error', message: 'id is required' });

  try {
    // Limit check
    const limitCheck = await checkLimit(req.user, id, req.ip);
    if (!limitCheck.allowed) {
      return res.status(403).json({ status: 'error', message: limitCheck.message });
    }

    const docRef = db.collection('videos').doc(id);
    const doc = await docRef.get();
    if (!doc.exists) {
      if (id.length === 24 || diskwala.extractDiskwalaFileId(id)) {
        try {
          const diskwalaUrl = `https://www.diskwala.com/app/${id}`;
          const host = req.get('host');
          const protocol = getProtocol(req);
          const parsed = await diskwala.parseDiskwalaUrl(diskwalaUrl, protocol, host);
          return res.json({
            status: 'success',
            data: {
              id: parsed.videoId,
              videoId: parsed.videoId,
              fs_id: parsed.videoId,
              shortUrl: parsed.videoId,
              rawUrl: diskwalaUrl,
              title: parsed.title,
              size: parsed.sizeFormatted || String(parsed.size),
              sizeFormatted: parsed.sizeFormatted,
              thumbnail: parsed.thumbnail,
              dlink: parsed.streamUrl,
              streamUrl: parsed.streamUrl,
              fastStreamUrl: parsed.streamUrl,
              downloadUrl: parsed.streamUrl,
              proxyUrl: parsed.streamUrl,
              resolutions: parsed.resolutions,
              provider: 'diskwala'
            }
          });
        } catch (e) {}
      }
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
    // ⚡ OPTIMIZATION: Removed wasted selectActiveCookie() call — parseWithCookieRotation()
    // below does its own full rotation and overrides any pre-selected cookie anyway.
    const customCookie = req.headers['x-terabox-cookie'] || null;

    // Generate the stream proxy URL by pre-resolving the direct link fresh for this details request
    const rawUrl = videoData.rawUrl || videoData.shortUrl;
    console.log(`[Details API] Pre-resolving direct link dynamically for video ${id} (forceRefresh: ${forceRefresh}, skipCookie: ${skipCookie})`);
    
    let freshDlink = "";
    let resolvedCookie = customCookie || '';
    let activeCookieServerName = "Server 01";
    let freshParsed = null;
    const workerUrl = selectWorkerUrl();
    try {
      const resolved = await parseWithCookieRotation(rawUrl, customCookie, req.user, { 
        forceRefresh: forceRefresh === 'true', 
        skipCookie: skipCookie,
        workerUrl 
      });
      freshParsed = resolved.parsedData;
      freshDlink = freshParsed.dlink || "";
      resolvedCookie = resolved.activeCookie || activeNdus;
      activeCookieServerName = resolved.activeCookieServerName || "Server 01";
    } catch (parseErr) {
      console.warn(`[Details API] Failed to pre-resolve direct link for video ${id}:`, parseErr.message);
    }

    const proxyStreamUrl = buildProxyStreamUrl(protocol, host, freshDlink || rawUrl, resolvedCookie, videoData.title, id, rawUrl, workerUrl);
    const hlsMasterUrl = `${protocol}://${host}/api/video/hls/master/${id}`;

    // Return the dynamically generated video details immediately
    const runtimeVideoData = {
      ...videoData,
      thumbnail: videoData.thumbnail || buildThumbnailUrl(protocol, host, id),
      streamUrl: proxyStreamUrl,
      hlsMasterUrl: hlsMasterUrl,
      dlink: freshDlink, // return resolved direct link for downloader or native players
      activeCookie: resolvedCookie,
      activeCookieServerName: activeCookieServerName,
      uk: freshParsed ? (freshParsed.uk || "") : "",
      shareid: freshParsed ? (freshParsed.shareid || "") : "",
      sign: freshParsed ? (freshParsed.sign || "") : "",
      timestamp: freshParsed ? (freshParsed.timestamp || "") : ""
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
    // Invalidate listing caches so hidden video is removed immediately
    clearVideoListCache();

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
      // For text query, pull a batch and filter in-memory since Firestore doesn't support full-text search.
      // ⚡ OPTIMIZATION: Reduced from 300 → 100 docs. 300 was overkill; titles are usually unique enough.
      const snapshot = await db.collection('videos')
        .orderBy('parsedAt', 'desc')
        .limit(100)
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
        // ⚡ OPTIMIZATION: 10-minute server-side cache for forYou base pool.
        // The score is seeded per-request anyway, so the underlying pool can be cached safely.
        const now = Date.now();
        let forYouPool;

        if (_forYouCache && (now - _forYouCacheTs < FOR_YOU_TTL_MS)) {
          console.log('[VideoCache] Serving forYou pool from cache (no Firestore read).');
          forYouPool = _forYouCache;
        } else {
          console.log('[VideoCache] ForYou cache miss — fetching 200 docs from Firestore.');
          const snapshot = await db.collection('videos')
            .orderBy('parsedAt', 'desc')
            .limit(200)
            .get();

          let rawPool = [];
          snapshot.forEach(doc => rawPool.push(doc.data()));
          rawPool = rawPool.filter(v => v.status !== 'hidden');

          _forYouCache = rawPool;
          _forYouCacheTs = now;
          forYouPool = rawPool;
        }

        list = [...forYouPool]; // shallow copy so per-request sort doesn't mutate the cache

        // Compute forYou scores per-request using seed
        const seedVal = parseInt(req.query.seed) || 0;
        list.forEach(v => {
          let hash = 0;
          for (let i = 0; i < (v.id || '').length; i++) {
            hash = ((hash << 5) - hash) + v.id.charCodeAt(i);
            hash |= 0;
          }
          const currentHour = Math.floor(now / (1000 * 60 * 60)) + seedVal;
          v.forYouScore = Math.abs(hash * currentHour) % 10000;
        });
        list.sort((a, b) => (b.forYouScore || 0) - (a.forYouScore || 0));

        // Paginate in-memory using lastKey
        let startIndex = 0;
        if (lastKey) {
          const idx = list.findIndex(v => v.id === lastKey);
          if (idx !== -1) startIndex = idx + 1;
        }
        const paginatedList = list.slice(startIndex, startIndex + limitVal);
        if (startIndex + limitVal < list.length) {
          nextLastKey = paginatedList[paginatedList.length - 1].id;
        }
        list = paginatedList;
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
        // ⚡ OPTIMIZATION: 10-minute server-side cache for trending results.
        // The 500-doc Firestore read is expensive and trending doesn't change every second.
        const now = Date.now();
        let sortedTrending;

        if (_trendingCache && (now - _trendingCacheTs < TRENDING_TTL_MS)) {
          console.log('[VideoCache] Serving trending from cache (no Firestore read).');
          sortedTrending = _trendingCache;
        } else {
          console.log('[VideoCache] Trending cache miss — fetching 100 docs from Firestore (1x per day).');
          const snapshot = await db.collection('videos')
            .orderBy('viewsCount', 'desc')
            .limit(100)
            .get();

          let rawList = [];
          snapshot.forEach(doc => rawList.push(doc.data()));

          // Filter hidden
          rawList = rawList.filter(v => v.status !== 'hidden');

          const DAY_MS = 24 * 60 * 60 * 1000;
          rawList.forEach(v => {
            const ageMs = now - getParsedAtMs(v.parsedAt);
            const ageDays = ageMs / DAY_MS;
            const views = v.viewsCount || 0;
            let timeBoost = 1.0;
            if (ageDays <= 7) timeBoost = 3.0;
            else if (ageDays <= 30) timeBoost = 2.0;
            else if (ageDays <= 90) timeBoost = 1.5;
            v.trendingScore = views * timeBoost;
          });
          rawList.sort((a, b) => (b.trendingScore || 0) - (a.trendingScore || 0));

          // Store in cache
          _trendingCache = rawList;
          _trendingCacheTs = now;
          sortedTrending = rawList;
        }

        list = sortedTrending;

        // Paginate in-memory using lastKey (document id)
        let startIndex = 0;
        if (lastKey) {
          const idx = list.findIndex(v => v.id === lastKey);
          if (idx !== -1) startIndex = idx + 1;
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
    const customCookie = req.headers['x-terabox-cookie'] || null;

    console.log(`[HLS Playlist] Resolving fresh link...`);
    const resolved = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, customCookie, req.user);
    const freshParsed = resolved.parsedData;
    const activeCookie = resolved.activeCookie;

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
        const customCookie = req.headers['x-terabox-cookie'] || null;
        
        // Dynamically resolve fallback stream URL on-the-fly
        const { parsedData: freshParsed, activeCookie } = await parseWithCookieRotation(videoData.rawUrl || videoData.shortUrl, customCookie, req.user);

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
