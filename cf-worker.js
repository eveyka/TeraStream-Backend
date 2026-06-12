/**
 * TeraStream - Cloudflare Worker Video Stream Proxy (HLS & Multi-Quality Enabled)
 * 
 * This worker acts as a secure, high-speed proxy to stream video links from TeraBox.
 * It supports both progressive MP4 streaming and dynamic multi-quality HLS (.m3u8) streaming.
 * 
 * For HLS, it:
 * 1. Fetches the HLS playlist from TeraBox.
 * 2. Rewrites segment (.ts) URLs to route back through this Worker's /segment endpoint.
 * 3. Proxies the .ts chunks attaching the original ndus cookie and Referer headers.
 * 4. Resolves CORS issues and ensures correct content-types for browsers.
 * 
 * Setup instructions:
 * 1. Create a new Cloudflare Worker.
 * 2. Paste this code into the Worker editor.
 * 3. Go to Worker Settings -> Variables -> Add Environment Variable:
 *    - Name: STREAM_SECRET_KEY
 *    - Value: <Your Secret Encryption Key (e.g. JupiterBaniaSecure472Key)>
 * 4. Deploy the Worker and copy its URL.
 * 5. Configure STREAM_PROXY_URL on your Vercel/production backend.
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Handle CORS Preflight OPTIONS Request
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Range, Authorization, Content-Type, X-Requested-With, X-Terabox-Cookie",
          "Access-Control-Max-Age": "86400"
        }
      });
    }

    const secretKey = env.STREAM_SECRET_KEY || 'default_secret_key_change_me_!';

    // Route A: TS Segment Proxy
    if (url.pathname === "/segment") {
      const encryptedToken = url.searchParams.get("token");
      const targetUrlBase64 = url.searchParams.get("url");

      if (!encryptedToken || !targetUrlBase64) {
        return new Response("Missing parameters", { 
          status: 400, 
          headers: { "Access-Control-Allow-Origin": "*" } 
        });
      }

      try {
        // Decrypt token to get ndus cookie
        const payload = await decryptToken(encryptedToken, secretKey);
        const ndus = payload.ndus;
        const targetUrl = atob(targetUrlBase64);

        const headers = new Headers();
        headers.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
        headers.set('Referer', 'https://www.terabox.com/');
        if (ndus) {
          headers.set('Cookie', `ndus=${ndus}; lang=en;`);
        }
        
        const clientRange = request.headers.get('Range');
        if (clientRange) {
          headers.set('Range', clientRange);
        }

        // Fetch segment recursively with manual redirect
        const response = await fetchWithRedirects(targetUrl, headers);

        const responseHeaders = new Headers(response.headers);
        responseHeaders.set('Access-Control-Allow-Origin', '*');
        responseHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        responseHeaders.set('Access-Control-Allow-Headers', '*');
        responseHeaders.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
        
        // Remove content-disposition and force content-type to video/MP2T for TS segments
        responseHeaders.delete('content-disposition');
        responseHeaders.set('content-type', 'video/MP2T');

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders
        });
      } catch (err) {
        return new Response(`Error: ${err.message}`, { 
          status: 500, 
          headers: { "Access-Control-Allow-Origin": "*" } 
        });
      }
    }

    // Default Route B: Stream Proxy (HLS playlist or MP4 direct stream)
    const encryptedToken = url.searchParams.get("token");
    const quality = url.searchParams.get("quality"); // 1080, 720, 480

    if (!encryptedToken) {
      return new Response("Missing token parameter", { 
        status: 400, 
        headers: { "Access-Control-Allow-Origin": "*" } 
      });
    }

    try {
      const payload = await decryptToken(encryptedToken, secretKey);
      const { dlink, ndus, shortUrl, uk, shareid, fs_id, sign, timestamp, randsk } = payload;

      if (!dlink) {
        return new Response("Decrypted payload missing stream URL", { 
          status: 400, 
          headers: { "Access-Control-Allow-Origin": "*" } 
        });
      }

      // If HLS quality is requested, resolve the playlist. If HLS fails, return error codes so Hls.js client can trigger fallback.
      if (quality) {
        if (!shortUrl) {
          return new Response("Missing shortUrl in token payload. Re-parse the link.", { 
            status: 400, 
            headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain;charset=UTF-8" } 
          });
        }
        try {
          let activeUk = uk;
          let activeShareid = shareid;
          let activeSign = sign || "";
          let activeTimestamp = timestamp || "";
          let activeRandsk = randsk || "";

          // Only fetch fresh credentials from shorturlinfo API if signatures are not already in the token payload
          if (!activeUk || !activeShareid || !activeSign || !activeTimestamp || !activeRandsk) {
            // 1. Fetch fresh sign, timestamp, and randsk from TeraBox shorturlinfo API
            const shortUrlInfoUrl = `https://www.terabox.com/api/shorturlinfo?app_id=250528&shorturl=1${shortUrl}&root=1&scene=`;
            
            const infoHeaders = new Headers();
            infoHeaders.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
            infoHeaders.set('Referer', 'https://www.terabox.com/');
            if (ndus) {
              infoHeaders.set('Cookie', `ndus=${ndus}; lang=en;`);
            }

            const infoRes = await fetch(shortUrlInfoUrl, {
              method: 'GET',
              headers: infoHeaders
            });
            const infoJson = await infoRes.json();

            if (infoJson.errno !== 0) {
              return new Response(`TeraBox shorturlinfo API returned error: ${infoJson.errno} (${infoJson.show_msg || 'Session expired or blocked'})`, {
                status: 502,
                headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain;charset=UTF-8" }
              });
            }

            activeUk = uk || infoJson.uk_str || infoJson.uk || "";
            activeShareid = shareid || infoJson.shareid || "";
            activeSign = infoJson.sign || "";
            activeTimestamp = infoJson.timestamp || "";
            activeRandsk = infoJson.randsk || "";

            if (!activeUk || !activeShareid || !activeSign || !activeTimestamp) {
              return new Response("Failed to retrieve mandatory HLS signatures from shorturlinfo API.", {
                status: 502,
                headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain;charset=UTF-8" }
              });
            }
          }

          // 2. Fetch M3U8 Playlist from TeraBox streaming API using retrieved signatures
          const type = `M3U8_AUTO_${quality}`;
          const streamingApiUrl = `https://www.terabox.com/share/streaming?app_id=250528&shorturl=1${shortUrl}&uk=${activeUk}&shareid=${activeShareid}&fid=${fs_id}&type=${type}&sign=${encodeURIComponent(activeSign)}&timestamp=${activeTimestamp}`;
          
          const streamingHeaders = new Headers();
          streamingHeaders.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
          streamingHeaders.set('Referer', 'https://www.terabox.com/');
          
          let cookieString = `lang=en;`;
          if (ndus) cookieString += `ndus=${ndus}; `;
          if (activeRandsk) cookieString += `bdshare_randsk=${encodeURIComponent(activeRandsk)};`;
          streamingHeaders.set('Cookie', cookieString);

          // Request TeraBox streaming playlist URL
          const apiResponse = await fetch(streamingApiUrl, {
            method: 'GET',
            headers: streamingHeaders
          });

          const apiJson = await apiResponse.json();
          if (apiJson.errno === 0 && apiJson.url) {
            const m3u8Url = apiJson.url;
            
            // Fetch the raw .m3u8 file
            const m3u8Response = await fetch(m3u8Url, {
              method: 'GET',
              headers: streamingHeaders
            });

            const m3u8Text = await m3u8Response.text();
            
            // Rewrite TS segments to proxy through this worker
            const lines = m3u8Text.split('\n');
            const rewrittenLines = [];
            for (let line of lines) {
              const trimmed = line.trim();
              if (trimmed && !trimmed.startsWith('#')) {
                const absoluteUrl = new URL(trimmed, m3u8Url).href;
                const encodedUrl = btoa(absoluteUrl);
                const proxySegmentUrl = `${url.origin}/segment?token=${encodeURIComponent(encryptedToken)}&url=${encodeURIComponent(encodedUrl)}`;
                rewrittenLines.push(proxySegmentUrl);
              } else {
                rewrittenLines.push(line);
              }
            }
            const rewrittenM3u8 = rewrittenLines.join('\n');

            return new Response(rewrittenM3u8, {
              status: 200,
              headers: {
                "Content-Type": "application/x-mpegURL",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
                "Access-Control-Allow-Headers": "*",
              }
            });
          } else {
            return new Response(`TeraBox streaming API returned error: ${apiJson.errno || 'No URL'} (${apiJson.show_msg || 'Check cookie/credentials'})`, {
              status: 502,
              headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain;charset=UTF-8" }
            });
          }
        } catch (hlsErr) {
          return new Response(`HLS streaming setup failed: ${hlsErr.message}`, {
            status: 500,
            headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain;charset=UTF-8" }
          });
        }
      }

      // Progressive MP4 Direct stream fallback (original logic)
      const headers = new Headers();
      headers.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
      headers.set('Referer', 'https://www.terabox.com/');
      if (ndus) {
        headers.set('Cookie', `ndus=${ndus}; lang=en;`);
      }
      
      const clientRange = request.headers.get('Range');
      if (clientRange) {
        headers.set('Range', clientRange);
      }

      const response = await fetchWithRedirects(dlink, headers);

      const responseHeaders = new Headers(response.headers);
      responseHeaders.set('Access-Control-Allow-Origin', '*');
      responseHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      responseHeaders.set('Access-Control-Allow-Headers', '*');
      responseHeaders.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');

      responseHeaders.delete('content-disposition');
      const contentType = responseHeaders.get('content-type') || '';
      if (!contentType.startsWith('video/')) {
        responseHeaders.set('content-type', 'video/mp4');
      }

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders
      });

    } catch (err) {
      console.error("Worker error:", err.message);
      return new Response(`Error: ${err.message}`, { 
        status: 500, 
        headers: { "Access-Control-Allow-Origin": "*" } 
      });
    }
  }
};

// Decryption helper using Web Crypto API
async function decryptToken(encryptedToken, secretKey) {
  const parts = encryptedToken.split(':');
  if (parts.length !== 2) throw new Error("Invalid token format");
  
  const ivHex = parts[0];
  const dataHex = parts[1];
  
  const ivMatches = ivHex.match(/.{1,2}/g);
  const dataMatches = dataHex.match(/.{1,2}/g);
  if (!ivMatches || !dataMatches) throw new Error("Invalid hex encoding");

  const iv = new Uint8Array(ivMatches.map(byte => parseInt(byte, 16)));
  const data = new Uint8Array(dataMatches.map(byte => parseInt(byte, 16)));

  const encoder = new TextEncoder();
  const keyBuffer = await crypto.subtle.digest("SHA-256", encoder.encode(secretKey));
  const key = await crypto.subtle.importKey(
    "raw",
    keyBuffer,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: iv },
    key,
    data
  );
  
  const payloadStr = new TextDecoder().decode(decrypted);
  return JSON.parse(payloadStr);
}

// Redirect follow helper
async function fetchWithRedirects(targetUrl, headers, maxRedirects = 5) {
  let currentUrl = targetUrl;
  let response = null;
  let redirectCount = 0;

  while (redirectCount < maxRedirects) {
    response = await fetch(currentUrl, {
      method: 'GET',
      headers: headers,
      redirect: 'manual'
    });

    if (response.status >= 300 && response.status < 400) {
      const redirectUrl = response.headers.get('location');
      if (!redirectUrl) {
        break;
      }
      currentUrl = new URL(redirectUrl, currentUrl).href;
      redirectCount++;
      continue;
    }
    break;
  }

  if (redirectCount >= maxRedirects) {
    throw new Error("Too many redirects");
  }

  return response;
}
