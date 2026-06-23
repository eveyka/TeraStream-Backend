const axios = require('axios');
const crypto = require('crypto');
const { selectWorkerUrl } = require('./workerPool');

const metadataCache = new Map();

// Periodic cleanup of expired metadataCache (every 10 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of metadataCache.entries()) {
    if (now > val.expiry) {
      metadataCache.delete(key);
    }
  }
}, 10 * 60 * 1000);

/**
 * Extracts the shorturl token from a TeraBox share link.
 * Example: https://www.terabox.app/s/1aB-C_D => "aB-C_D" (stripping leading '1')
 * @param {string} rawUrl 
 * @returns {string|null}
 */
function extractShortUrl(rawUrl) {
  if (!rawUrl) return null;
  const cleanUrl = rawUrl.trim().replace(/[\r\n\t]/g, '');
  // If it's already a short token (does not contain slashes or protocol)
  if (!cleanUrl.includes("://") && !cleanUrl.includes("/")) {
    if (cleanUrl.startsWith("1")) return cleanUrl.substring(1);
    return cleanUrl;
  }
  try {
    const parsed = new URL(cleanUrl);
    let shorturl = null;

    // Pattern 1: /s/1AbCdEf or /s/AbCdEf
    const sMatch = parsed.pathname.match(/\/s\/(1[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/);
    if (sMatch && sMatch[1]) {
      shorturl = sMatch[1];
    } else {
      // Pattern 2: ?surl=AbCdEf
      const surl = parsed.searchParams.get("surl");
      if (surl) shorturl = surl;
    }

    if (shorturl) {
      if (shorturl.startsWith("1")) return shorturl.substring(1);
      return shorturl;
    }
  } catch (_) {}
  return null;
}

/**
 * Extracts the full token from a TeraBox share link (including leading '1').
 * @param {string} rawUrl 
 * @returns {string|null}
 */
function extractFullToken(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    let token = null;

    const sMatch = parsed.pathname.match(/\/s\/(1[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/);
    if (sMatch && sMatch[1]) {
      token = sMatch[1];
    } else {
      const surl = parsed.searchParams.get("surl");
      if (surl) token = surl;
    }

    return token;
  } catch (_) {}
  return null;
}

/**
 * Helper to find substring between start and end delimiters.
 */
function findBetween(str, startDelim, endDelim) {
  const startIdx = str.indexOf(startDelim);
  if (startIdx === -1) return null;
  const afterStart = startIdx + startDelim.length;
  const endIdx = str.indexOf(endDelim, afterStart);
  if (endIdx === -1) return null;
  return str.substring(afterStart, endIdx);
}

/**
 * Parses Set-Cookie headers and updates the cookie jar.
 */
function parseSetCookie(setCookieHeaders, cookieJar = {}) {
  if (!setCookieHeaders) return cookieJar;
  const headers = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  
  for (const header of headers) {
    const parts = header.split(';');
    if (parts.length > 0) {
      const cookiePart = parts[0].trim();
      const eqIdx = cookiePart.indexOf('=');
      if (eqIdx !== -1) {
        const key = cookiePart.substring(0, eqIdx).trim();
        const val = cookiePart.substring(eqIdx + 1).trim();
        if (key && val) {
          cookieJar[key] = val;
        }
      }
    }
  }
  return cookieJar;
}

/**
 * Formats a cookie jar into a Cookie header string.
 */
function getCookieString(cookieJar) {
  return Object.entries(cookieJar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/**
 * Helper to fetch a URL through the custom Cloudflare Worker proxy.
 */
async function fetchViaProxy(targetUrl, ndus) {
  const customProxy = process.env.STREAM_PROXY_URL || '';
  if (!customProxy) {
    throw new Error("Proxy URL not configured");
  }
  
  const tokenPayload = JSON.stringify({ dlink: targetUrl, ndus });
  const token = encryptStreamToken(tokenPayload);
  const proxyUrl = `${customProxy.replace(/\/$/, '')}?token=${encodeURIComponent(token)}`;
  
  const response = await axios.get(proxyUrl, {
    timeout: 15000,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    }
  });
  
  return {
    data: response.data,
    finalUrl: response.headers['x-final-url'] || targetUrl
  };
}

/**
 * Fetches public share metadata locally with domain rotation to bypass blocks.
 * This does not resolve the final play/download link.
 */
async function fetchMetadataLocally(shorturl, cookieStr, UA) {
  const domains = [
    "www.1024tera.com",
    "www.teraboxapp.com",
    "www.terabox.com",
    "www.teraboxlink.com",
    "www.momotera.com",
    "www.mihaterabox.com"
  ];
  
  let listData = null;
  let successDomain = "www.1024tera.com";
  
  // Directly fetch share list using mobile app parameters and headers
  for (const domain of domains) {
    const listUrl = `https://${domain}/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
    try {
      console.log(`[Parser] Attempting list fetch from: ${domain}`);
      const listRes = await axios.get(listUrl, {
        timeout: 4000,
        headers: { 
          "User-Agent": "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36", 
          "Cookie": cookieStr, 
          "X-Requested-With": "com.dubox.drive",
          "Accept": "application/json",
          "Referer": `https://${domain}/`
        }
      });
      const data = listRes.data;
      if (data && (data.errno ?? data.code ?? -1) === 0) {
        listData = data;
        successDomain = domain;
        console.log(`[Parser] List fetch SUCCESS from domain: ${domain}`);
        break;
      }
      console.warn(`[Parser] Domain ${domain} returned error: ${data?.errmsg || 'errno != 0'}`);
    } catch (htmlErr) {
      console.warn(`[Parser] Failed to fetch list from domain ${domain}: ${htmlErr.message}`);
    }
  }

  if (!listData) {
    throw new Error("Failed to fetch share list from all domains");
  }

  const fileList = listData.list || [];
  if (fileList.length === 0) throw new Error("No files found in this share link.");

  const videoExtensions = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".3gp", ".m4v", ".ts", ".wmv"];
  let file = fileList.find(f => videoExtensions.some(e => (f.server_filename || "").toLowerCase().endsWith(e)));
  if (!file) file = fileList[0];

  const shareid = String(listData.shareid || listData.share_id || "");
  const ukVal = String(listData.uk || "");
  const fid = String(file.fs_id || file.fid || "");

  const sizeInBytes = parseInt(file.size || "0");
  const sizeMb = (sizeInBytes / (1024 * 1024)).toFixed(2);
  const sizeText = parseFloat(sizeMb) > 1024 ? `${(parseFloat(sizeMb) / 1024).toFixed(2)} GB` : `${sizeMb} MB`;
  
  // Extract sign and timestamp from thumbs URL
  let sign = "";
  let timestamp = String(listData.server_time || "");
  const thumbUrlStr = file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "";
  if (thumbUrlStr) {
    try {
      const u = new URL(thumbUrlStr);
      sign = u.searchParams.get("sign") || "";
      timestamp = u.searchParams.get("time") || timestamp;
    } catch (_) {}
  }
  const thumbnail = file.thumbs ? (file.thumbs.url3 || file.thumbs.url2 || file.thumbs.url1 || "") : "";

  return {
    title: file.server_filename || "Unknown Video.mp4",
    size: sizeText,
    thumbnail,
    shortUrl: shorturl,
    fs_id: fid,
    jsToken: "",
    logid: "",
    shareid,
    uk: ukVal,
    sign,
    timestamp,
    file_dlink: file.dlink || null,
    successDomain
  };
}

/**
 * Resolves the final download/play link using local metadata with CF Worker (Strategy 1)
 * or direct /share/download API requests (Strategy 2).
 */
async function resolveLocalMetadataDlink(metadata, ndus, customProxy, UA, cookieStr, sharePage, shorturl) {
  const { title, size, thumbnail, fs_id: fid, jsToken, logid, shareid, uk: ukVal, sign, timestamp: tsVal, file_dlink, successDomain } = metadata;
  const targetDomain = successDomain || "www.teraboxapp.com";

  // If dlink already in list response (for some premium files/environments)
  if (file_dlink) {
    console.log(`[Parser] Direct API returned dlink in list response!`);
    return {
      title, size, thumbnail, dlink: file_dlink, shortUrl: shorturl,
      fs_id: fid, jsToken, logid, shareid, uk: ukVal, sign, timestamp: tsVal
    };
  }

  // Strategy 1: Call Cloudflare Worker (using resolve mode)
  if (customProxy) {
    console.log(`[Parser] Routing resolver via CF Worker: ${customProxy}`);
    try {
      const resolverUrl = `${customProxy.replace(/\/$/, '')}?mode=resolve&surl=${shorturl}&ndus=${encodeURIComponent(ndus || '')}`;
      const resolverResponse = await axios.get(resolverUrl, {
        timeout: 8000,
        headers: { "User-Agent": UA }
      });

      const result = resolverResponse.data;

      if (!result.error && result.dlink) {
        console.log(`[Parser] CF Worker resolver SUCCESS. dlink obtained.`);
        return {
          title, size, thumbnail, dlink: result.dlink, shortUrl: shorturl,
          fs_id: fid, jsToken, logid, shareid, uk: ukVal, sign, timestamp: tsVal
        };
      }
      console.warn(`[Parser] CF Worker resolver returned error: ${result.errmsg} (${result.errno}). Trying direct fallback...`);
    } catch (proxyErr) {
      console.warn(`[Parser] CF Worker resolver failed: ${proxyErr.message}. Trying direct fallback...`);
    }
  }

  // Strategy 2: Try direct /share/download call (if worker failed or not configured)
  if (sign && shareid && ukVal && fid) {
    console.log(`[Parser] Trying direct /share/download via ${targetDomain}...`);
    try {
      const dlUrl = `https://${targetDomain}/share/download?app_id=250528&uk=${ukVal}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${tsVal}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
      let dlRes = await axios.get(dlUrl, {
        timeout: 8000,
        maxRedirects: 0,
        validateStatus: (s) => true,
        headers: { 
          "User-Agent": "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36", 
          "Cookie": cookieStr, 
          "X-Requested-With": "com.dubox.drive",
          "Referer": `https://${targetDomain}/`,
          "Accept": "application/json"
        }
      });

      if (dlRes.status >= 300 && dlRes.status < 400 && dlRes.headers.location) {
        // Follow redirect to the target download server
        console.log(`[Parser] Following redirect of /share/download to: ${dlRes.headers.location.substring(0, 80)}...`);
        dlRes = await axios.get(dlRes.headers.location, {
          timeout: 8000,
          maxRedirects: 0,
          validateStatus: (s) => true,
          headers: { 
            "User-Agent": "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36", 
            "Cookie": cookieStr, 
            "X-Requested-With": "com.dubox.drive",
            "Referer": `https://${targetDomain}/`,
            "Accept": "application/json"
          }
        });
      }

      const dlData = dlRes.data;
      if (dlData && dlData.errno === 0 && dlData.dlink) {
        console.log(`[Parser] Direct /share/download returned dlink in JSON!`);
        return {
          title, size, thumbnail, dlink: dlData.dlink, shortUrl: shorturl,
          fs_id: fid, jsToken: "", logid: "", shareid, uk: ukVal, sign, timestamp: tsVal
        };
      }
      throw new Error(`Direct /share/download failed: errno=${dlData?.errno}, errmsg=${dlData?.errmsg}`);
    } catch (dlErr) {
      throw new Error(`Direct /share/download error: ${dlErr.message}`);
    }
  }

  throw new Error("No local metadata resolution strategy succeeded.");
}

/**
 * Resolves the final download/play link using the Legacy Worker Proxy (Strategy 3).
 * This acts as the final fallback and runs entirely on the Cloudflare edge to bypass local server blocks.
 */
async function resolveWithLegacyProxy(shorturl, ndus) {
  const proxyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${shorturl}&raw=1`;
  const proxyResponse = await axios.get(proxyUrl, {
    timeout: 8000,
    headers: {
      "Cookie": `ndus=${ndus};`,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    }
  });

  const upstream = proxyResponse.data?.upstream || proxyResponse.data?.data;
  if (!upstream) throw new Error("Proxy response is missing upstream or data property.");

  const errno = upstream.errno ?? upstream.code ?? -1;
  if (errno !== 0) {
    let msg = `TeraBox API (via Proxy) returned error (code ${errno})`;
    if (upstream.errmsg) msg = `${upstream.errmsg} (${errno})`;
    throw new Error(msg);
  }

  const list = upstream.list;
  if (!list || list.length === 0) throw new Error("No files found in this share link (via Proxy).");

  const videoExtensions = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".3gp", ".m4v", ".ts", ".wmv"];
  let file = list.find(f => videoExtensions.some(e => (f.server_filename || "").toLowerCase().endsWith(e)));
  if (!file) file = list[0];

  const sizeInBytes = parseInt(file.size || "0");
  const sizeMb = (sizeInBytes / (1024 * 1024)).toFixed(2);
  const sizeText = parseFloat(sizeMb) > 1024 ? `${(parseFloat(sizeMb) / 1024).toFixed(2)} GB` : `${sizeMb} MB`;
  const thumbnail = file.thumbs ? (file.thumbs.url3 || file.thumbs.url2 || file.thumbs.url1 || "") : "";

  if (!file.dlink) throw new Error("Direct download link (dlink) not found in TeraBox response (via Proxy).");

  const shareidVal = upstream.shareid || upstream.share_id || "";
  const ukVal2 = upstream.uk || "";
  const timeVal = upstream.server_time || "";

  console.log(`[Parser] Successfully parsed using legacy proxy fallback.`);
  return {
    title: file.server_filename || "Unknown Video.mp4",
    size: sizeText,
    thumbnail,
    dlink: file.dlink,
    shortUrl: shorturl,
    fs_id: file.fs_id || file.fid || "",
    jsToken: "",
    logid: "",
    shareid: String(shareidVal),
    uk: String(ukVal2),
    sign: "",
    timestamp: String(timeVal)
  };
}

/**
 * Resolves the final download/play link using the custom Cloudflare Edge Proxy (Option 4).
 * This runs entirely on the Cloudflare edge to bypass local server blocks and latency.
 */
async function resolveWithCustomProxy(shorturl, ndus, customProxy) {
  const proxyUrl = `${customProxy.replace(/\/$/, '')}?mode=resolve&surl=${shorturl}&ndus=${encodeURIComponent(ndus || '')}`;
  const proxyResponse = await axios.get(proxyUrl, {
    timeout: 8000,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    }
  });

  const data = proxyResponse.data;
  if (!data) throw new Error("Custom Proxy response missing data.");
  if (data.error) throw new Error(data.errmsg || "Unknown proxy error");

  console.log(`[Parser] Successfully parsed using CUSTOM Edge Proxy!`);
  return {
    title: data.title || "Unknown Video.mp4",
    size: data.size || "0 MB",
    thumbnail: data.thumbnail || "",
    dlink: data.dlink,
    shortUrl: shorturl,
    fs_id: data.fs_id || "",
    jsToken: "",
    logid: "",
    shareid: data.shareid || "",
    uk: data.uk || "",
    sign: data.sign || "",
    timestamp: data.timestamp || ""
  };
}

/**
 * Parses a TeraBox share link and extracts metadata & download link.
 * Strategy:
 *   1. If STREAM_PROXY_URL configured → call CF Worker ?mode=resolve (edge IPs bypass blocks)
 *   2. Else → direct call to 1024tera.com /share/list + /share/download
 *   3. Fallback: old proxy resolver at tbx-proxy worker
 * @param {string} shareUrl - The TeraBox share link.
 * @param {string} ndus - The user or default ndus session cookie.
 * @returns {Promise<object>} Parsed video information.
 */
async function parseTeraBoxLink(shareUrl, ndus, options = {}) {
  if (!shareUrl) {
    throw new Error("Missing TeraBox URL parameter");
  }

  const shorturl = extractShortUrl(shareUrl);
  if (!shorturl) {
    throw new Error("Invalid TeraBox share link format. Make sure it contains /s/ or surl=");
  }

  const customProxy = options.workerUrl || selectWorkerUrl();
  const cookieStr = `ndus=${ndus || ''}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;

  console.log(`[Parser] Resolving shorturl: ${shorturl}`);

  const cacheKey = `meta_${shorturl}`;
  let metadata = null;

  // Try to retrieve cached metadata first
  if (options.forceRefresh) {
    console.log(`[Parser Cache] Bypassing and clearing metadata cache for shorturl: ${shorturl} due to forceRefresh`);
    metadataCache.delete(cacheKey);
  } else {
    const cachedMeta = metadataCache.get(cacheKey);
    if (cachedMeta && Date.now() < cachedMeta.expiry) {
      console.log(`[Parser Cache] Hit metadata cache for shorturl: ${shorturl}`);
      metadata = cachedMeta.data;
    }
  }

  // If we have cached metadata, try local resolve (Strategy 1 & 2) first, and fallback to Strategy 3 on error.
  
  // Strategy 1 (Option 4 Turbo): Use Custom Edge Proxy for SUPERFAST 1-step extraction
  let proxyResolveError = null;
  if (customProxy) {
    try {
      console.log(`[Parser] Strategy 1: Using Custom Edge Proxy for SUPERFAST resolution...`);
      const result = await resolveWithCustomProxy(shorturl, ndus, customProxy);
      // Cache for future requests (do NOT cache the dynamic dlink)
      const cacheData = { ...result };
      delete cacheData.dlink;
      metadataCache.set(cacheKey, { data: cacheData, expiry: Date.now() + 60 * 60 * 1000 });
      return result;
    } catch (err) {
      console.warn(`[Parser] Custom Edge Proxy failed: ${err.message}. Falling back to local resolution...`);
      proxyResolveError = err;
      
      const errMsg = err.message.toLowerCase();
      const isCookieErr = errMsg.includes('need verify') || 
                          errMsg.includes('session expired') || 
                          errMsg.includes('400310') || 
                          errMsg.includes('4000020') || 
                          errMsg.includes('460020') || 
                          errMsg.includes('-6') || 
                          errMsg.includes('-9');
      if (isCookieErr) {
        throw err;
      }
    }
  }

  // Strategy 2: Local Server Extraction (Fallback)
  let localResolveError = null;
  if (metadata) {
    try {
      return await resolveLocalMetadataDlink(metadata, ndus, customProxy, UA, cookieStr, sharePage, shorturl);
    } catch (err) {
      console.warn(`[Parser] Cached metadata resolution failed: ${err.message}. Trying legacy proxy fallback...`);
      localResolveError = err;
      
      const errMsg = err.message.toLowerCase();
      const isCookieErr = errMsg.includes('need verify') || 
                          errMsg.includes('session expired') || 
                          errMsg.includes('400310') || 
                          errMsg.includes('4000020') || 
                          errMsg.includes('460020') || 
                          errMsg.includes('-6') || 
                          errMsg.includes('-9');
      if (isCookieErr) {
        throw err;
      }
    }
  } else {
    // If not cached, try to fetch metadata locally and resolve
    try {
      metadata = await fetchMetadataLocally(shorturl, cookieStr, UA);
      // Cache immediately upon successful fetch (do NOT cache the direct link)
      const cacheData = { ...metadata };
      delete cacheData.file_dlink;
      metadataCache.set(cacheKey, { data: cacheData, expiry: Date.now() + 60 * 60 * 1000 });

      return await resolveLocalMetadataDlink(metadata, ndus, customProxy, UA, cookieStr, sharePage, shorturl);
    } catch (err) {
      console.warn(`[Parser] Local metadata fetch/resolution failed: ${err.message}. Trying legacy proxy fallback...`);
      localResolveError = err;
      
      const errMsg = err.message.toLowerCase();
      const isCookieErr = errMsg.includes('need verify') || 
                          errMsg.includes('session expired') || 
                          errMsg.includes('400310') || 
                          errMsg.includes('4000020') || 
                          errMsg.includes('460020') || 
                          errMsg.includes('-6') || 
                          errMsg.includes('-9');
      if (isCookieErr) {
        throw err;
      }
    }
  }

  // Strategy 3: Legacy Cloudflare proxy fallback (our final fallback)
  console.log(`[Parser] Trying legacy proxy fallback...`);
  try {
    const result = await resolveWithLegacyProxy(shorturl, ndus);
    
    // Extract metadata from the proxy response to populate cache for future requests
    const legacyMetadata = {
      title: result.title,
      size: result.size,
      thumbnail: result.thumbnail,
      shortUrl: result.shortUrl,
      fs_id: result.fs_id,
      jsToken: result.jsToken,
      logid: result.logid,
      shareid: result.shareid,
      uk: result.uk,
      sign: result.sign,
      timestamp: result.timestamp,
      file_dlink: null
    };
    metadataCache.set(cacheKey, { data: legacyMetadata, expiry: Date.now() + 60 * 60 * 1000 });
    
    return result;
  } catch (proxyErr) {
    console.error(`[Parser] All strategies failed. Last error:`, proxyErr.message);
    const details = proxyErr.response?.data?.details || proxyErr.response?.data;
    if (details && (details.errmsg || details.error)) {
      const errMsg = details.errmsg || details.error;
      const errNo = details.errno || details.code || '';
      throw new Error(`${errMsg} (${errNo})`);
    }
    throw localResolveError || proxyErr;
  }
}

const SECRET = process.env.STREAM_SECRET_KEY || 'default_secret_key_change_me_!';
const ENCRYPTION_KEY = crypto.createHash('sha256').update(SECRET).digest(); // Exactly 32 bytes key
const IV_LENGTH = 16; // 16 bytes IV

/**
 * Encrypts a stream payload containing dlink and ndus.
 */
function encryptStreamToken(payload) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
  let encrypted = cipher.update(payload, 'utf8');
  encrypted = Buffer.concat([encrypted, cipher.final()]);
  return iv.toString('hex') + ':' + encrypted.toString('hex');
}

/**
 * Decrypts a stream token and returns the payload string.
 */
function decryptStreamToken(token) {
  const parts = token.split(':');
  if (parts.length !== 2) throw new Error("Invalid token format");
  const iv = Buffer.from(parts[0], 'hex');
  const encryptedText = Buffer.from(parts[1], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
  let decrypted = decipher.update(encryptedText);
  decrypted = Buffer.concat([decrypted, decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Builds a secure streaming proxy URL. Supports both direct dlinks and raw share URLs.
 */
function buildProxyStreamUrl(protocol, host, dlinkOrRawUrl, ndus, title, videoId = null, rawUrl = null, workerUrl = null) {
  const cleanUrl = dlinkOrRawUrl ? dlinkOrRawUrl.trim().replace(/[\r\n\t]/g, '') : '';
  const isRaw = cleanUrl && (
    cleanUrl.includes('/s/') || 
    cleanUrl.includes('surl=') || 
    cleanUrl.includes('sharing/link') || 
    (!cleanUrl.includes('/') && !cleanUrl.includes('://'))
  );

  const payloadObj = {};
  if (isRaw) {
    payloadObj.rawUrl = cleanUrl;
  } else {
    payloadObj.dlink = cleanUrl;
    if (rawUrl) {
      payloadObj.rawUrl = rawUrl.trim().replace(/[\r\n\t]/g, '');
    }
  }

  if (ndus) payloadObj.ndus = ndus;
  if (videoId) payloadObj.videoId = videoId;
  if (protocol && host) {
    payloadObj.backendUrl = `${protocol}://${host}`;
  }

  const tokenPayload = JSON.stringify(payloadObj);
  const token = encryptStreamToken(tokenPayload);
  const cleanTitle = (title || 'video.mp4')
    .replace(/[^\w\s\-\.]/g, '') // remove special chars
    .replace(/\s+/g, '-');        // replace spaces with hyphens
  const fileName = encodeURIComponent(cleanTitle);

  const customStreamProxy = workerUrl || selectWorkerUrl();
  let streamBaseUrl = `${protocol}://${host}/api/video/stream`;
  if (customStreamProxy) {
    streamBaseUrl = customStreamProxy.replace(/\/$/, '');
  }

  return `${streamBaseUrl}?token=${encodeURIComponent(token)}&file_name=${fileName}`;
}

/**
 * Builds a dynamic thumbnail proxy URL.
 */
function buildThumbnailUrl(protocol, host, videoId) {
  return `${protocol}://${host}/api/video/thumbnail/${videoId}`;
}

/**
 * Strictly verifies if a TeraBox cookie is valid by checking the user profile.
 * This directly validates the ndus cookie without relying on file shares.
 */
async function verifyTeraBoxCookie(ndus, testUrls = []) {
  try {
    const testShortUrl = "9qoxWdM4yNhAt8qdVMdSVA";
    const cookieStr = `ndus=${ndus}; lang=en;`;
    const UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
    const headers = {
      "User-Agent": UA,
      "Cookie": cookieStr,
      "X-Requested-With": "com.dubox.drive",
      "Accept": "application/json",
      "Referer": "https://www.1024tera.com/"
    };

    // 1. Fetch list directly
    const listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${testShortUrl}&root=1&page=1&num=20`;
    const listRes = await axios.get(listUrl, {
      timeout: 10000,
      headers
    });
    
    const listData = listRes.data;
    if (listData.errno !== 0) {
      throw new Error(`Share list fetch failed (code ${listData.errno})`);
    }

    const file = listData.list && listData.list[0];
    if (!file) throw new Error("No files in test share link");
    const fid = file.fs_id || file.fid;
    const shareid = listData.shareid || listData.share_id;
    const uk = listData.uk;

    // 2. Request streaming link via /play/stream
    const dlUrl = `https://www.1024tera.com/play/stream?app_id=250528&uk=${uk}&shareid=${shareid}&fid=${fid}`;
    const dlRes = await axios.get(dlUrl, {
      timeout: 10000,
      maxRedirects: 0,
      validateStatus: () => true,
      headers: {
        ...headers,
        "Accept-Encoding": "identity",
        "Accept": "*/*"
      }
    });

    if (dlRes.status >= 300 && dlRes.status < 400 && dlRes.headers.location) {
      return true; // Success!
    }

    const dlData = dlRes.data || {};
    if (dlData.errno === 0 && dlData.dlink) {
      return true; // Success!
    }

    const errNo = dlData.errno ?? dlRes.status;
    const errMsg = dlData.errmsg || "failed to obtain dlink via play/stream";
    throw new Error(`Verification failed on download step (code ${errNo}: ${errMsg})`);

  } catch (err) {
    throw new Error(`Cookie verification failed: ${err.message}`);
  }
}

module.exports = {
  extractShortUrl,
  extractFullToken,
  parseTeraBoxLink: async (shareUrl, ndus, options = {}) => {
    const result = await parseTeraBoxLink(shareUrl, ndus, options);
    if (result && result.dlink) {
      result.dlink = result.dlink.trim().replace(/^http:\/\//i, 'https://');
    }
    return result;
  },
  encryptStreamToken,
  decryptStreamToken,
  buildProxyStreamUrl,
  buildThumbnailUrl,
  verifyTeraBoxCookie
};
