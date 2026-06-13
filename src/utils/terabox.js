const axios = require('axios');
const crypto = require('crypto');

/**
 * Extracts the shorturl token from a TeraBox share link.
 * Example: https://www.terabox.app/s/1aB-C_D => "aB-C_D" (stripping leading '1')
 * @param {string} rawUrl 
 * @returns {string|null}
 */
function extractShortUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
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
 * Parses a TeraBox share link and extracts metadata & download link.
 * Strategy:
 *   1. If STREAM_PROXY_URL configured → call CF Worker ?mode=resolve (edge IPs bypass blocks)
 *   2. Else → direct call to 1024tera.com /share/list + /share/download
 *   3. Fallback: old proxy resolver at tbx-proxy worker
 * @param {string} shareUrl - The TeraBox share link.
 * @param {string} ndus - The user or default ndus session cookie.
 * @returns {Promise<object>} Parsed video information.
 */
async function parseTeraBoxLink(shareUrl, ndus) {
  if (!shareUrl) {
    throw new Error("Missing TeraBox URL parameter");
  }

  const shorturl = extractShortUrl(shareUrl);
  if (!shorturl) {
    throw new Error("Invalid TeraBox share link format. Make sure it contains /s/ or surl=");
  }

  const customProxy = process.env.STREAM_PROXY_URL || '';

  console.log(`[Parser] Resolving shorturl: ${shorturl}`);

  // ── STRATEGY 1: Use CF Worker ?mode=resolve (primary - bypasses all IP blocks) ──
  if (customProxy) {
    console.log(`[Parser] Using CF Worker resolver: ${customProxy}`);
    try {
      const resolverUrl = `${customProxy.replace(/\/$/, '')}?mode=resolve&surl=${encodeURIComponent(shorturl)}&ndus=${encodeURIComponent(ndus || '')}`;
      const resolverResponse = await axios.get(resolverUrl, {
        timeout: 20000,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        }
      });

      const result = resolverResponse.data;

      if (!result.error && result.dlink) {
        console.log(`[Parser] CF Worker resolver SUCCESS. dlink obtained.`);
        const sizeInBytes = parseInt(result.size || "0");
        const sizeMb = (sizeInBytes / (1024 * 1024)).toFixed(2);
        const sizeText = parseFloat(sizeMb) > 1024 ? `${(parseFloat(sizeMb) / 1024).toFixed(2)} GB` : `${sizeMb} MB`;

        return {
          title: result.title || "Unknown Video.mp4",
          size: sizeText,
          thumbnail: result.thumbnail || "",
          dlink: result.dlink,
          shortUrl: shorturl,
          fs_id: result.fs_id || "",
          jsToken: "",
          logid: "",
          shareid: String(result.shareid || ""),
          uk: String(result.uk || ""),
          sign: result.sign || "",
          timestamp: String(result.timestamp || "")
        };
      }

      // Worker returned an error — log it but don't throw yet, try direct method
      console.warn(`[Parser] CF Worker resolver returned error: ${result.errmsg} (${result.errno}). Trying direct fallback...`);
    } catch (proxyErr) {
      console.warn(`[Parser] CF Worker resolver request failed: ${proxyErr.message}. Trying direct fallback...`);
    }
  }

  // ── STRATEGY 2: Direct 1024tera.com API call (works for non-blocked IPs) ──
  console.log(`[Parser] Trying direct 1024tera.com API...`);
  try {
    const cookieStr = `ndus=${ndus || ''}; lang=en;`;
    const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

    // 2a: Get share page HTML to extract sign/uk/jsToken
    const sharePage = `https://www.1024tera.com/sharing/link?surl=${shorturl}`;
    let sign = "", timestamp = "", uk = "", jsToken = "", logid = "";

    try {
      const htmlRes = await axios.get(sharePage, {
        timeout: 8000,
        maxRedirects: 5,
        responseType: 'text',
        headers: { "User-Agent": UA, "Cookie": cookieStr, "Accept": "text/html,application/xhtml+xml,*/*;q=0.8" }
      });
      const html = htmlRes.data;

      // Extract jsToken
      const fn1 = html.match(/fn%28%22([^%]+)%22%29/);
      const fn2 = html.match(/fn\("([^"]+)"\)/);
      if (fn1) jsToken = fn1[1];
      else if (fn2) jsToken = fn2[1];

      logid = findBetween(html, "dp-logid=", "&") || "";
      if (!logid) { const m = html.match(/dp-logid=([^&"'\s]+)/); if (m) logid = m[1]; }

      // Extract from og:image
      const ogMatch = html.match(/<meta property="og:image" content="(.*?)"/);
      if (ogMatch) {
        try {
          const u = new URL(ogMatch[1].replace(/&amp;/g, '&'));
          sign = u.searchParams.get("sign") || "";
          timestamp = u.searchParams.get("time") || "";
          uk = u.searchParams.get("vuk") || "";
        } catch (_) {}
      }
      console.log(`[Parser] HTML extracted: jsToken=${jsToken ? 'YES' : 'NO'}, sign=${sign ? 'YES' : 'NO'}, uk=${uk}`);
    } catch (htmlErr) {
      console.warn(`[Parser] Failed to get share page HTML: ${htmlErr.message}`);
    }

    // 2b: Get share list
    let listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
    if (jsToken) listUrl += `&web=1&channel=0&jsToken=${encodeURIComponent(jsToken)}`;
    if (logid) listUrl += `&dp-logid=${encodeURIComponent(logid)}`;

    const listRes = await axios.get(listUrl, {
      timeout: 10000,
      headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": sharePage, "Accept": "application/json" }
    });

    const listErrno = listRes.data.errno ?? listRes.data.code ?? -1;
    if (listErrno !== 0) {
      throw new Error(`Share list error: ${listRes.data.errmsg} (${listErrno})`);
    }

    const fileList = listRes.data.list || [];
    if (fileList.length === 0) throw new Error("No files found in this share link.");

    const videoExtensions = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".3gp", ".m4v", ".ts", ".wmv"];
    let file = fileList.find(f => videoExtensions.some(e => (f.server_filename || "").toLowerCase().endsWith(e)));
    if (!file) file = fileList[0];

    const shareid = String(listRes.data.shareid || listRes.data.share_id || "");
    const ukVal = String(listRes.data.uk || uk || "");
    const tsVal = String(listRes.data.server_time || timestamp || "");
    const fid = String(file.fs_id || file.fid || "");

    const sizeInBytes = parseInt(file.size || "0");
    const sizeMb = (sizeInBytes / (1024 * 1024)).toFixed(2);
    const sizeText = parseFloat(sizeMb) > 1024 ? `${(parseFloat(sizeMb) / 1024).toFixed(2)} GB` : `${sizeMb} MB`;
    const thumbnail = file.thumbs ? (file.thumbs.url3 || file.thumbs.url2 || file.thumbs.url1 || "") : "";

    // If dlink already in list response, great!
    if (file.dlink) {
      console.log(`[Parser] Direct API returned dlink in list response!`);
      return {
        title: file.server_filename || "Unknown Video.mp4",
        size: sizeText, thumbnail, dlink: file.dlink, shortUrl: shorturl,
        fs_id: fid, jsToken, logid, shareid, uk: ukVal, sign, timestamp: tsVal
      };
    }

    // 2c: Try /share/download to get dlink
    if (sign && shareid && ukVal && fid) {
      console.log(`[Parser] Trying /share/download to get dlink...`);
      try {
        const dlUrl = `https://www.1024tera.com/share/download?app_id=250528&uk=${ukVal}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${tsVal}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
        const dlRes = await axios.get(dlUrl, {
          timeout: 10000,
          maxRedirects: 0,
          validateStatus: (s) => true,
          headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": sharePage, "Accept": "application/json" }
        });

        if (dlRes.status >= 300 && dlRes.status < 400 && dlRes.headers.location) {
          const dlink = dlRes.headers.location;
          console.log(`[Parser] /share/download redirect gave dlink!`);
          return {
            title: file.server_filename || "Unknown Video.mp4",
            size: sizeText, thumbnail, dlink, shortUrl: shorturl,
            fs_id: fid, jsToken, logid, shareid, uk: ukVal, sign, timestamp: tsVal
          };
        }

        const dlData = dlRes.data;
        if (dlData && dlData.errno === 0 && dlData.dlink) {
          console.log(`[Parser] /share/download returned dlink in JSON!`);
          return {
            title: file.server_filename || "Unknown Video.mp4",
            size: sizeText, thumbnail, dlink: dlData.dlink, shortUrl: shorturl,
            fs_id: fid, jsToken, logid, shareid, uk: ukVal, sign, timestamp: tsVal
          };
        }
        console.warn(`[Parser] /share/download failed: errno=${dlData?.errno}, errmsg=${dlData?.errmsg}`);
      } catch (dlErr) {
        console.warn(`[Parser] /share/download error: ${dlErr.message}`);
      }
    }

    // dlink still not found via direct method, fall through to old proxy
    console.warn(`[Parser] Direct method could not get dlink. Trying legacy proxy fallback...`);
  } catch (directErr) {
    console.warn(`[Parser] Direct 1024tera.com strategy failed: ${directErr.message}. Trying legacy proxy...`);
  }

  // ── STRATEGY 3: Legacy Cloudflare proxy fallback ─────────────────────────────
  console.log(`[Parser] Trying legacy proxy fallback at tbx-proxy.shakir-ansarii075.workers.dev...`);
  try {
    const proxyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${shorturl}&raw=1`;
    const proxyResponse = await axios.get(proxyUrl, {
      timeout: 15000,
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

    const shareid = upstream.shareid || upstream.share_id || "";
    const ukVal = upstream.uk || "";
    const timeVal = upstream.server_time || "";

    console.log(`[Parser] Successfully parsed using legacy proxy fallback.`);
    return {
      title: file.server_filename || "Unknown Video.mp4",
      size: sizeText, thumbnail, dlink: file.dlink, shortUrl: shorturl,
      fs_id: file.fs_id || file.fid || "",
      jsToken: "", logid: "",
      shareid: String(shareid),
      uk: String(ukVal),
      sign: "",
      timestamp: String(timeVal)
    };
  } catch (proxyErr) {
    console.error(`[Parser] All strategies failed. Last error:`, proxyErr.message);
    const details = proxyErr.response?.data?.details || proxyErr.response?.data;
    if (details && (details.errmsg || details.error)) {
      const errMsg = details.errmsg || details.error;
      const errNo = details.errno || details.code || '';
      throw new Error(`${errMsg} (${errNo})`);
    }
    throw new Error(`Proxy fallback failed: ${proxyErr.message}`);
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
 * Builds a secure streaming proxy URL.
 */
function buildProxyStreamUrl(protocol, host, dlink, ndus, title) {
  const tokenPayload = JSON.stringify({ dlink, ndus });
  const token = encryptStreamToken(tokenPayload);
  const cleanTitle = (title || 'video.mp4')
    .replace(/[^\w\s\-\.]/g, '') // remove special chars
    .replace(/\s+/g, '-');        // replace spaces with hyphens
  const fileName = encodeURIComponent(cleanTitle);

  const customStreamProxy = process.env.STREAM_PROXY_URL || '';
  let streamBaseUrl = `${protocol}://${host}/api/video/stream`;
  if (customStreamProxy) {
    streamBaseUrl = customStreamProxy.replace(/\/$/, '');
  }

  return `${streamBaseUrl}?token=${encodeURIComponent(token)}&file_name=${fileName}`;
}

module.exports = {
  extractShortUrl,
  extractFullToken,
  parseTeraBoxLink,
  encryptStreamToken,
  decryptStreamToken,
  buildProxyStreamUrl
};
