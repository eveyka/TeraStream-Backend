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

  // Declare variables in the function scope so they are preserved in the catch block!
  let jsToken = "";
  let logid = "";
  let sign = "";
  let timestamp = "";
  let uk = "";

  try {
    let currentUrl = shareUrl;
    if (shareUrl.includes('/s/')) {
      const fullToken = extractFullToken(shareUrl) || shorturl;
      const parsedShare = new URL(shareUrl);
      const host = parsedShare.host || 'www.terabox.app';
      currentUrl = `${parsedShare.protocol || 'https:'}//${host}/s/${fullToken}`;
    }
    
    let redirectCount = 0;
    let lastHtml = "";
    let lastResponseUrl = currentUrl;

    const cookieJar = {
      ndus: ndus,
      lang: 'en'
    };

    console.log(`[Parser] Starting standard parsing for shorturl: ${shorturl}`);

    const customProxy = process.env.STREAM_PROXY_URL || '';
    
    if (customProxy) {
      console.log(`[Parser] Routing page fetch through worker proxy: ${customProxy}`);
      const proxyResult = await fetchViaProxy(currentUrl, ndus);
      lastHtml = proxyResult.data;
      lastResponseUrl = proxyResult.finalUrl;
    } else {
      // Fetch the sharing page by following redirects manually to propagate cookies
      while (redirectCount < 5) {
        console.log(`[Parser] Redirect ${redirectCount}: ${currentUrl}`);
        try {
          const response = await axios.get(currentUrl, {
            maxRedirects: 0, // Follow manual
            validateStatus: (status) => status >= 200 && status < 400,
            timeout: 3000, // 3s fast timeout to trigger proxy fallback quickly if blocked
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              "Cookie": getCookieString(cookieJar),
              "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
              "Accept-Language": "en-US,en;q=0.9"
            }
          });

          lastResponseUrl = currentUrl;
          parseSetCookie(response.headers['set-cookie'], cookieJar);

          if (response.status >= 300 && response.status < 400) {
            let location = response.headers.location;
            if (!location) break;

            if (location.startsWith("/")) {
              const parsedCurrent = new URL(currentUrl);
              location = `${parsedCurrent.origin}${location}`;
            }

            currentUrl = location;
            redirectCount++;
          } else {
            lastHtml = response.data;
            break;
          }
        } catch (err) {
          console.error(`[Parser] Redirect loop error:`, err.message);
          break;
        }
      }
    }

    // Extract jsToken, logid, and streaming parameters from page html
    if (lastHtml) {
      jsToken = findBetween(lastHtml, "fn%28%22", "%22%29") || findBetween(lastHtml, 'fn("', '")') || "";
      if (!jsToken) {
        const jsMatch = lastHtml.match(/fn\(\"([^\"]+)\"\)/) || lastHtml.match(/fn%28%22([^%]+)%22%29/);
        if (jsMatch) jsToken = jsMatch[1];
      }

      logid = findBetween(lastHtml, "dp-logid=", "&") || "";
      if (!logid) {
        const logidMatch = lastHtml.match(/dp-logid=([^&"'\s]+)/) || lastHtml.match(/"dp-logid"\s*:\s*"([^"]+)"/) || lastHtml.match(/dp-logid":"([^"]+)"/);
        if (logidMatch) logid = logidMatch[1];
      }

      // Extract sign, timestamp (time), and uk (vuk) from og:image meta tag
      const ogImageMatch = lastHtml.match(/<meta property="og:image" content="(.*?)"/) || lastHtml.match(/property="og:image" content="(.*?)"/);
      if (ogImageMatch) {
        try {
          const ogImageUrl = ogImageMatch[1].replace(/&amp;/g, '&');
          const urlObj = new URL(ogImageUrl);
          sign = urlObj.searchParams.get("sign") || "";
          timestamp = urlObj.searchParams.get("time") || "";
          uk = urlObj.searchParams.get("vuk") || "";
        } catch (_) {}
      }

      // Fallbacks if og:image parsing failed or parameters are empty
      if (!sign) {
        const signMatch = lastHtml.match(/"sign"\s*:\s*"(.*?)"/) || lastHtml.match(/sign\s*:\s*"(.*?)"/);
        if (signMatch) sign = signMatch[1];
      }
      if (!timestamp) {
        const timeMatch = lastHtml.match(/"timestamp"\s*:\s*(\d+)/) || lastHtml.match(/timestamp\s*:\s*(\d+)/) || lastHtml.match(/"server_time"\s*:\s*(\d+)/);
        if (timeMatch) timestamp = timeMatch[1];
      }
      if (!uk) {
        const ukMatch = lastHtml.match(/"uk"\s*:\s*"(.*?)"/) || lastHtml.match(/uk\s*:\s*"(.*?)"/);
        if (ukMatch) uk = ukMatch[1];
      }

      console.log(`[Parser] Extracted jsToken: ${jsToken ? 'YES' : 'NO'}, dp-logid: ${logid || 'NONE'}, sign: ${sign ? 'YES' : 'NO'}, timestamp: ${timestamp || 'NONE'}, uk: ${uk || 'NONE'}`);
    }

    // Query TeraBox share API list matching the final redirect origin domain scope
    const parsedResponseUrl = new URL(lastResponseUrl);
    const apiEndpointBase = parsedResponseUrl.origin;
    let apiEndpoint = `${apiEndpointBase}/share/list?app_id=250528&shorturl=${shorturl}&root=1`;
    if (jsToken) {
      apiEndpoint += `&web=1&channel=0&jsToken=${encodeURIComponent(jsToken)}`;
    }
    if (logid) {
      apiEndpoint += `&dp-logid=${encodeURIComponent(logid)}`;
    }
    apiEndpoint += `&page=1&num=20&by=name&order=asc&site_referer=`;

    console.log(`[Parser] Fetching files list from: ${apiEndpoint}`);

    let apiData;
    if (customProxy) {
      console.log(`[Parser] Routing API list fetch through worker proxy: ${customProxy}`);
      const proxyResult = await fetchViaProxy(apiEndpoint, ndus);
      apiData = typeof proxyResult.data === 'string' ? JSON.parse(proxyResult.data) : proxyResult.data;
    } else {
      const apiResponse = await axios.get(apiEndpoint, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Cookie": getCookieString(cookieJar),
          "Referer": lastResponseUrl, // Referer matching the final loaded page URL
          "Accept": "application/json, text/plain, */*",
          "Accept-Language": "en-US,en;q=0.9"
        }
      });
      apiData = apiResponse.data;
    }
    const errno = apiData.errno ?? apiData.code ?? -1;

    if (errno !== 0) {
      let msg = `TeraBox API returned error (code ${errno})`;
      if (errno === -9 || errno === -6) {
        msg = "Session expired or invalid. Re-authenticate standard cookie.";
      } else if (errno === 2) {
        msg = "Invalid or broken share link.";
      } else if (errno === 105) {
        msg = "This share link has been deleted or has expired.";
      } else if (apiData.errmsg) {
        msg = `${apiData.errmsg} (${errno})`;
      }
      throw new Error(msg);
    }

    const list = apiData.list;
    if (!list || list.length === 0) {
      throw new Error("No files found in this share link.");
    }

    // Filter for the first video file, fall back to first file
    const videoExtensions = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".3gp", ".m4v", ".ts", ".wmv"];
    let file = list.find((f) => {
      const nameLower = (f.server_filename || "").toLowerCase();
      return videoExtensions.some((ext) => nameLower.endsWith(ext));
    });
    if (!file) file = list[0];

    const sizeInBytes = parseInt(file.size || "0");
    const sizeMb = (sizeInBytes / (1024 * 1024)).toFixed(2);
    const sizeText = parseFloat(sizeMb) > 1024 ? `${(parseFloat(sizeMb) / 1024).toFixed(2)} GB` : `${sizeMb} MB`;

    const thumbnail = file.thumbs
      ? file.thumbs.url3 || file.thumbs.url2 || file.thumbs.url1 || ""
      : "";

    let shareid = apiData.share_id || apiData.shareid || "";
    if (!uk && apiData.uk) uk = String(apiData.uk);
    if (!timestamp && apiData.server_time) timestamp = String(apiData.server_time);

    // If direct download link (dlink) is not found in standard share response list (often happens for guests/expired sessions)
    // we query the fallback proxy to obtain the dlink, and merge it with our extracted page metadata!
    if (!file.dlink) {
      console.warn("[Parser] Direct download link (dlink) not found in standard list response. Invoking proxy fallback to resolve dlink...");
      try {
        const proxyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${shorturl}&raw=1`;
        const proxyResponse = await axios.get(proxyUrl, {
          headers: {
            "Cookie": `ndus=${ndus};`,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
          }
        });
        
        const upstream = proxyResponse.data?.upstream || proxyResponse.data?.data;
        if (upstream && (upstream.errno ?? upstream.code ?? -1) === 0 && upstream.list && upstream.list.length > 0) {
          let proxyFile = upstream.list.find((f) => {
            const nameLower = (f.server_filename || "").toLowerCase();
            return videoExtensions.some((ext) => nameLower.endsWith(ext));
          });
          if (!proxyFile) proxyFile = upstream.list[0];
          
          if (proxyFile.dlink) {
            console.log("[Parser] Successfully resolved missing dlink via proxy fallback.");
            file.dlink = proxyFile.dlink;
            if (!uk && upstream.uk) uk = String(upstream.uk);
            if (!shareid && (upstream.shareid || upstream.share_id)) shareid = upstream.shareid || upstream.share_id;
            if (!timestamp && upstream.server_time) timestamp = String(upstream.server_time);
          }
        }
      } catch (fallbackErr) {
        console.warn("[Parser] Proxy fallback dlink resolution failed:", fallbackErr.message);
      }
    }

    if (!file.dlink) {
      throw new Error("Direct download link (dlink) not found in TeraBox response.");
    }

    return {
      title: file.server_filename || "Unknown Video.mp4",
      size: sizeText,
      thumbnail: thumbnail,
      dlink: file.dlink,
      shortUrl: shorturl,
      fs_id: file.fs_id || file.fid || "",
      jsToken,
      logid,
      shareid: String(shareid),
      uk: uk || String(apiData.uk || ""),
      sign,
      timestamp: timestamp || String(apiData.server_time || "")
    };
  } catch (err) {
    console.warn(`[Parser] Standard scraping failed: ${err.message}. Trying Cloudflare Worker proxy fallback...`);
    try {
      const proxyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${shorturl}&raw=1`;
      const proxyResponse = await axios.get(proxyUrl, {
        headers: {
          "Cookie": `ndus=${ndus};`,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        }
      });
      
      const upstream = proxyResponse.data?.upstream || proxyResponse.data?.data;
      if (!upstream) {
        throw new Error("Proxy response is missing upstream or data property.");
      }
      
      const errno = upstream.errno ?? upstream.code ?? -1;
      if (errno !== 0) {
        let msg = `TeraBox API (via Proxy) returned error (code ${errno})`;
        if (upstream.errmsg) {
          msg = `${upstream.errmsg} (${errno})`;
        }
        throw new Error(msg);
      }
      
      const list = upstream.list;
      if (!list || list.length === 0) {
        throw new Error("No files found in this share link (via Proxy).");
      }
      
      const videoExtensions = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".3gp", ".m4v", ".ts", ".wmv"];
      let file = list.find((f) => {
        const nameLower = (f.server_filename || "").toLowerCase();
        return videoExtensions.some((ext) => nameLower.endsWith(ext));
      });
      if (!file) file = list[0];
      
      const sizeInBytes = parseInt(file.size || "0");
      const sizeMb = (sizeInBytes / (1024 * 1024)).toFixed(2);
      const sizeText = parseFloat(sizeMb) > 1024 ? `${(parseFloat(sizeMb) / 1024).toFixed(2)} GB` : `${sizeMb} MB`;
      
      const thumbnail = file.thumbs
        ? file.thumbs.url3 || file.thumbs.url2 || file.thumbs.url1 || ""
        : "";
        
      if (!file.dlink) {
        throw new Error("Direct download link (dlink) not found in TeraBox response (via Proxy).");
      }
      
      const shareid = upstream.shareid || upstream.share_id || "";
      const ukVal = upstream.uk || "";
      const timeVal = upstream.server_time || "";

      console.log(`[Parser] Successfully parsed using Cloudflare Worker proxy.`);
      return {
        title: file.server_filename || "Unknown Video.mp4",
        size: sizeText,
        thumbnail: thumbnail,
        dlink: file.dlink,
        shortUrl: shorturl,
        fs_id: file.fs_id || file.fid || "",
        jsToken: jsToken || "",
        logid: logid || "",
        shareid: String(shareid),
        uk: String(ukVal || uk),
        sign: sign || "", // Keep the standard parsed sign if available!
        timestamp: String(timestamp || timeVal) // Keep standard timestamp if available!
      };
    } catch (proxyErr) {
      console.error(`[Parser] Proxy fallback also failed:`, proxyErr.message);
      const details = proxyErr.response?.data?.details || proxyErr.response?.data;
      if (details && (details.errmsg || details.error)) {
        const errMsg = details.errmsg || details.error;
        const errNo = details.errno || details.code || '';
        throw new Error(`${errMsg} (${errNo})`);
      }
      throw new Error(`Proxy fallback failed: ${proxyErr.message}`);
    }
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
