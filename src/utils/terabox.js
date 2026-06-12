const axios = require('axios');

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

  try {
    const fullToken = extractFullToken(shareUrl) || shorturl;
    const parsedShare = new URL(shareUrl);
    const host = parsedShare.host || 'www.terabox.app';
    let currentUrl = `${parsedShare.protocol || 'https:'}//${host}/s/${fullToken}`;
    let redirectCount = 0;
    let lastHtml = "";
    let lastResponseUrl = currentUrl;

    const cookieJar = {
      ndus: ndus,
      lang: 'en'
    };

    console.log(`[Parser] Starting standard parsing for shorturl: ${shorturl}`);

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

    // Extract jsToken and logid from page html
    let jsToken = "";
    let logid = "";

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

      console.log(`[Parser] Extracted jsToken: ${jsToken ? 'YES' : 'NO'}, dp-logid: ${logid || 'NONE'}`);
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

    const apiResponse = await axios.get(apiEndpoint, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Cookie": getCookieString(cookieJar),
        "Referer": lastResponseUrl, // Referer matching the final loaded page URL
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });

    const apiData = apiResponse.data;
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
      logid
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
      
      console.log(`[Parser] Successfully parsed using Cloudflare Worker proxy.`);
      return {
        title: file.server_filename || "Unknown Video.mp4",
        size: sizeText,
        thumbnail: thumbnail,
        dlink: file.dlink,
        shortUrl: shorturl,
        fs_id: file.fs_id || file.fid || "",
        jsToken: "",
        logid: ""
      };
    } catch (proxyErr) {
      console.error(`[Parser] Proxy fallback also failed:`, proxyErr.message);
      throw err; // throw the original error if fallback also failed
    }
  }
}

module.exports = {
  extractShortUrl,
  extractFullToken,
  parseTeraBoxLink
};
