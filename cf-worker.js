/**
 * TeraStream - Cloudflare Worker Video Stream Proxy + Share Resolver (TURBO MODE v3)
 *
 * New in v3:
 * - ?mode=resolve&surl=SHORT_TOKEN&ndus=COOKIE  →  resolves a TeraBox share URL
 *   to get dlink + metadata from Cloudflare edge IPs (bypasses Vercel IP blocks).
 * - Streaming proxy is unchanged (TURBO MODE v2).
 *
 * Setup:
 * 1. Create a Cloudflare Worker and paste this code.
 * 2. Settings → Variables → Add:
 *    STREAM_SECRET_KEY = JupiterBaniaSecure472Key
 * 3. Deploy and set STREAM_PROXY_URL in your Vercel backend.
 */

// ─── Config ────────────────────────────────────────────────────────────────────
const TURBO_CHUNKS      = 16;                    // Parallel connections
const FIRST_CHUNK_BYTES = 1 * 1024 * 1024;      // 1 MB — optimized first chunk for faster initial playback start
const MIN_TURBO_BYTES   = 100 * 1024 * 1024 * 1024; // Disable turbo mode streamPipeline to avoid chunked encoding issues
const CACHE_TTL         = 10800;                 // 3 hours (TeraBox link validity)
const MAX_REDIRECTS     = 5;

// ─── Helpers ──────────────────────────────────────────────────────────────────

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

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Authorization, Content-Type, X-Requested-With",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, X-Final-URL, X-Turbo",
    ...extra,
  };
}

function extractShortUrl(rawUrl) {
  if (!rawUrl) return null;
  const cleanUrl = rawUrl.trim().replace(/[\r\n\t]/g, '');
  if (!cleanUrl.includes("://") && !cleanUrl.includes("/")) {
    if (cleanUrl.startsWith("1")) return cleanUrl.substring(1);
    return cleanUrl;
  }
  try {
    const parsed = new URL(cleanUrl);
    let shorturl = null;
    const sMatch = parsed.pathname.match(/\/s\/(1[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/);
    if (sMatch && sMatch[1]) {
      shorturl = sMatch[1];
    } else {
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

function cleanCacheKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const fid = u.searchParams.get("fid") || "";
    if (u.pathname.startsWith("/file/") || u.pathname.includes("/pcs/")) {
      return `${u.origin}${u.pathname}?fid=${fid}`;
    }
    return rawUrl;
  } catch (_) { return rawUrl; }
}

/** Check if a response contains a TeraBox JSON error (even with status 200). */
async function isResponseErrorJson(response) {
  if (!response) return false;
  const ct = response.headers.get("content-type") || "";
  // Bypass reading body for binary video streams to prevent memory/CPU exhaustion crashes
  if (ct.includes("video/") || ct.includes("octet-stream") || ct.includes("application/mp4")) {
    return false;
  }
  try {
    const clone = response.clone();
    const text = await clone.text();
    if (text.includes("errno") && (text.includes("need verify") || text.includes("400310") || text.includes("460020"))) {
      return true;
    }
  } catch (_) {}
  return false;
}

/** Check if a response content-type is video-like (not HTML/JSON error page). */
function isResponseVideo(response) {
  if (!response) return false;
  const ct = response.headers.get("content-type") || "";
  // Accept video/* or octet-stream. Reject text/html, application/json, etc.
  return (
    ct.startsWith("video/") ||
    ct.includes("octet-stream") ||
    ct.includes("application/mp4")
  );
}


/** Follow TeraBox redirects manually so Cookie/Referer headers are preserved. */
async function resolveUrl(startUrl, headers) {
  let url = startUrl;
  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const res = await fetch(url, { headers, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) break;
      url = new URL(loc, url).href;
    } else {
      return { finalUrl: url, response: res };
    }
  }
  return { finalUrl: url, response: null };
}

async function decryptToken(token, secret) {
  const parts = token.split(":");
  if (parts.length !== 2) throw new Error("Invalid token format");
  const iv   = new Uint8Array(parts[0].match(/.{2}/g).map(b => parseInt(b, 16)));
  const data = new Uint8Array(parts[1].match(/.{2}/g).map(b => parseInt(b, 16)));
  const enc  = new TextEncoder();
  const kb   = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  const key  = await crypto.subtle.importKey("raw", kb, { name: "AES-CBC" }, false, ["decrypt"]);
  const dec  = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, data);
  return JSON.parse(new TextDecoder().decode(dec));
}

/** Fetch a single byte-range with Cloudflare edge caching. */
function fetchRange(url, baseHeaders, start, end) {
  const h = new Headers(baseHeaders);
  h.set("Range", `bytes=${start}-${end}`);
  return fetch(url, {
    method: "GET",
    headers: h,
    redirect: "follow",
    cf: {
      cacheEverything: true,
      cacheTtl: CACHE_TTL,
      cacheKey: `${cleanCacheKey(url)}_r${start}`,
    },
  });
}

/** Retrieve resolved metadata from Cloudflare cache only (no fetch). */
async function getMetadataFromCacheOnly(dlink) {
  const cacheKeyStr = `https://resolved-metadata-cache.local/${encodeURIComponent(cleanCacheKey(dlink))}`;
  const cacheKey = new Request(cacheKeyStr);
  const cache = caches.default;
  try {
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      const data = await cachedResponse.json();
      if (data && data.finalUrl && data.totalSize) {
        console.log("[Metadata Cache] Cache HIT (Only):", data.finalUrl, "Size:", data.totalSize);
        return data;
      }
    }
  } catch (err) {
    console.warn("[Metadata Cache] Match failed:", err.message);
  }
  return null;
}

/** Retrieve resolved final redirect URL and totalSize from Cloudflare edge cache or resolve. */
async function getMetadataWithCache(dlink, baseHeaders) {
  const cacheKeyStr = `https://resolved-metadata-cache.local/${encodeURIComponent(cleanCacheKey(dlink))}`;
  const cacheKey = new Request(cacheKeyStr);
  const cache = caches.default;

  try {
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      const data = await cachedResponse.json();
      if (data && data.finalUrl && data.totalSize) {
        console.log("[Metadata Cache] Cache HIT:", data.finalUrl, "Size:", data.totalSize);
        return data;
      }
    }
  } catch (err) {
    console.warn("[Metadata Cache] Match failed:", err.message);
  }

  console.log("[Metadata Cache] Cache MISS. Resolving redirects...");
  const probeH = new Headers(baseHeaders);
  probeH.set("Range", "bytes=0-0");
  const { response, finalUrl } = await resolveUrl(dlink, probeH);
  if (!response) {
    throw new Error("Failed to resolve metadata from TeraBox");
  }

  let totalSize = 0;
  const cr = response.headers.get("content-range");
  if (cr) {
    const tm = cr.match(/\/(\d+)$/);
    if (tm) totalSize = parseInt(tm[1]);
  }
  if (!totalSize) {
    const cl = response.headers.get("content-length");
    if (cl) totalSize = parseInt(cl);
  }

  const result = { finalUrl, totalSize };

  // Only cache if the probe response was video-like (not HTML/JSON error)
  if (finalUrl && totalSize > 0 && response && isResponseVideo(response)) {
    try {
      await cache.put(cacheKey, new Response(JSON.stringify(result), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=10800"
        }
      }));
      console.log("[Metadata Cache] Cached resolved metadata.");
    } catch (err) {
      console.warn("[Metadata Cache] Put failed:", err.message);
    }
  } else if (totalSize === 0 || (response && !isResponseVideo(response))) {
    console.warn("[Metadata Cache] Probe response was not video — skipping cache to prevent caching stale URLs.");
  }

  return result;
}

/** Pre-cache metadata asynchronously on initial video request. */
async function saveMetadataToCache(dlink, finalUrl, totalSize) {
  if (!finalUrl || totalSize <= 0) return;
  const cacheKeyStr = `https://resolved-metadata-cache.local/${encodeURIComponent(cleanCacheKey(dlink))}`;
  const cache = caches.default;
  try {
    await cache.put(new Request(cacheKeyStr), new Response(JSON.stringify({ finalUrl, totalSize }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=10800"
      }
    }));
    console.log("[Metadata Cache] Pre-cached metadata from initial request:", finalUrl);
  } catch (err) {
    console.warn("[Metadata Cache] Save failed:", err.message);
  }
}

/**
 * DOUBLE-BUFFERED STREAM PIPELINE:
 * - Streams the current chunk to the client immediately.
 * - Prefetches the next chunk in parallel in the background.
 * - Never blocks the stream on downloading the entire file (avoids high latency/throttling).
 * - Bypasses TeraBox concurrency/rate-limiting by keeping at most 2 requests open.
 */
async function streamPipeline(finalUrl, teraHeaders, rangeStart, rangeEnd, initialResponsePromise = null) {
  const CHUNK_SIZE = 6 * 1024 * 1024; // 6 MB sliding chunks — larger = fewer requests = less buffering
  
  const { readable, writable } = new TransformStream();

  (async () => {
    try {
      let currentPos = rangeStart;
      let nextPrefetchPromise = null;

      // If we already resolved the first chunk (initial load request), reuse it
      if (initialResponsePromise) {
        nextPrefetchPromise = initialResponsePromise;
        currentPos = rangeStart + FIRST_CHUNK_BYTES;
      } else {
        // Kick off the first chunk request
        const firstChunkEnd = Math.min(rangeEnd, currentPos + CHUNK_SIZE - 1);
        nextPrefetchPromise = fetchRange(finalUrl, teraHeaders, currentPos, firstChunkEnd);
        currentPos = firstChunkEnd + 1;
      }

      while (currentPos <= rangeEnd || nextPrefetchPromise !== null) {
        // 1. Await the current active chunk response
        const response = await nextPrefetchPromise;
        nextPrefetchPromise = null;

        // 2. Start prefetching the next chunk in parallel if there is more data remaining
        if (currentPos <= rangeEnd) {
          const nextChunkEnd = Math.min(rangeEnd, currentPos + CHUNK_SIZE - 1);
          nextPrefetchPromise = fetchRange(finalUrl, teraHeaders, currentPos, nextChunkEnd);
          currentPos = nextChunkEnd + 1;
        }

        // 3. Pipe the current chunk's stream bytes to the client (NATIVE SPEED)
        if (response && response.body) {
          // Cloudflare's native C++ pipeline is 100x faster than a manual JS while-loop
          await response.body.pipeTo(writable, { preventClose: true });
        }
      }
    } catch (e) {
      console.error("[Pipeline] Error during progressive streaming:", e.message);
    } finally {
      // Safely close the stream when all chunks are done
      try {
        const writer = writable.getWriter();
        await writer.close();
      } catch (_) {}
    }
  })();

  return readable;
}


// ─── Share Resolver Helper ────────────────────────────────────────────────────

/**
 * Resolves a TeraBox share link shorturl to get dlink + metadata.
 * Called from Cloudflare edge, bypassing server-IP blocks on Vercel.
 */
async function resolveShareLink(shorturl, ndus) {
  const cookieStr = ndus ? `ndus=${ndus}; lang=en;` : `lang=en;`;
  // Mobile app User-Agent and package headers to bypass bot blocks
  const UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
  const videoExts = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".3gp", ".m4v", ".ts", ".wmv"];

  const tryLegacyProxy = async () => {
    console.log("[Worker] Attempting legacy proxy resolution for surl:", shorturl);
    try {
      const legacyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${shorturl}&raw=1`;
      const legacyRes = await fetch(legacyUrl, {
        headers: {
          "Cookie": `ndus=${ndus || ''};`,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        }
      });
      const legacyData = await legacyRes.json();
      const upstream = legacyData.upstream || legacyData.data;
      if (upstream && upstream.errno === 0 && upstream.list && upstream.list.length > 0) {
        const legacyFile = upstream.list.find(f => videoExts.some(e => (f.server_filename || "").toLowerCase().endsWith(e))) || upstream.list[0];
        if (legacyFile.dlink) {
          console.log("[Worker] Legacy proxy resolution success:", legacyFile.dlink);
          return {
            error: false,
            title: legacyFile.server_filename,
            size: legacyFile.size,
            thumbnail: legacyFile.thumbs?.url3 || legacyFile.thumbs?.url2 || legacyFile.thumbs?.url1 || "",
            dlink: legacyFile.dlink,
            fs_id: String(legacyFile.fs_id || legacyFile.fid || ""),
            shareid: String(upstream.shareid || upstream.share_id || ""),
            uk: String(upstream.uk || ""),
            sign: "",
            timestamp: String(upstream.server_time || "")
          };
        }
      }
    } catch (err) {
      console.error("[Worker] Legacy proxy resolution error:", err.message);
    }
    return null;
  };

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

  // Step 1: Call share/list using rotated domains with Mobile headers (Emulate Android clienttype=3)
  for (const domain of domains) {
    const listUrl = `https://${domain}/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc&clienttype=3&channel=googleplay`;
    try {
      console.log(`[Worker] Fetching list from: ${domain}`);
      const listRes = await fetch(listUrl, {
        headers: {
          "User-Agent": UA,
          "Cookie": cookieStr,
          "X-Requested-With": "com.dubox.drive",
          "Accept": "application/json",
          "Referer": `https://${domain}/`
        },
        signal: AbortSignal.timeout(4000)
      });
      const data = await listRes.json();
      if (data && (data.errno ?? data.code ?? -1) === 0) {
        listData = data;
        successDomain = domain;
        console.log(`[Worker] Successful list fetch from domain: ${domain}`);
        break;
      } else {
        console.warn(`[Worker] Domain ${domain} returned error: ${data?.errmsg || 'errno != 0'}`);
      }
    } catch (err) {
      console.warn(`[Worker] Failed to fetch list from domain ${domain}:`, err.message);
    }
  }

  // Fallback to legacy proxy if list fetch failed on all domains
  if (!listData) {
    console.warn("[Worker] All domains failed to fetch list. Trying legacy proxy...");
    const legacyResult = await tryLegacyProxy();
    if (legacyResult) return legacyResult;
    return { error: true, errno: -1, errmsg: "Failed to fetch share list from all domains" };
  }

  const fileList = listData.list || [];
  if (fileList.length === 0) {
    return { error: true, errno: -1, errmsg: "No files found in share" };
  }

  const shareid = String(listData.shareid || listData.share_id || "");
  const ukVal   = String(listData.uk || "");

  // Find first video file
  let file = fileList.find(f => videoExts.some(e => (f.server_filename || "").toLowerCase().endsWith(e)));
  if (!file) file = fileList[0];

  const fid = String(file.fs_id || file.fid || "");

  // If dlink is already in the list response (some environments/premium files)
  if (file.dlink) {
    return {
      error: false,
      title: file.server_filename,
      size: file.size,
      thumbnail: file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "",
      dlink: file.dlink,
      fs_id: fid,
      shareid, uk: ukVal, sign: "", timestamp: String(listData.server_time || "")
    };
  }

  // Extract sign and timestamp from thumbs URL
  let sign = "";
  let tsVal = String(listData.server_time || "");
  const thumbUrlStr = file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "";
  if (thumbUrlStr) {
    try {
      const u = new URL(thumbUrlStr);
      sign = u.searchParams.get("sign") || "";
      tsVal = u.searchParams.get("time") || tsVal;
    } catch (_) {}
  }

  // Step 2: Get streaming/download link via /share/download (No HTML scraping!)
  // Configured to emulate Android app query parameters instead of web browser parameters
  if (sign && shareid && ukVal && fid) {
    const dlUrl = `https://${successDomain}/share/download?app_id=250528&uk=${ukVal}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${tsVal}&fid_list=[${fid}]&primaryid=${fid}&clienttype=3&channel=googleplay&web=0`;
    try {
      console.log(`[Worker] Fetching download link from: ${successDomain}`);
      let dlRes = await fetch(dlUrl, {
        headers: {
          "User-Agent": UA,
          "Cookie": cookieStr,
          "X-Requested-With": "com.dubox.drive",
          "Referer": `https://${successDomain}/`,
          "Accept": "application/json"
        },
        redirect: "manual"
      });

      if (dlRes.status >= 300 && dlRes.status < 400 && dlRes.headers.get("location")) {
        // Follow redirect to the target download server
        const nextUrl = dlRes.headers.get("location");
        console.log(`[Worker] Following redirect of /share/download...`);
        dlRes = await fetch(nextUrl, {
          headers: {
            "User-Agent": UA,
            "Cookie": cookieStr,
            "X-Requested-With": "com.dubox.drive",
            "Referer": `https://${successDomain}/`,
            "Accept": "application/json"
          },
          redirect: "manual"
        });
      }

      const dlData = await dlRes.json().catch(() => ({}));
      if (dlData.errno === 0 && dlData.dlink) {
        console.log(`[Worker] /share/download success!`);
        return {
          error: false,
          title: file.server_filename,
          size: file.size,
          thumbnail: file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "",
          dlink: dlData.dlink,
          fs_id: fid,
          shareid, uk: ukVal, sign, timestamp: tsVal
        };
      }
      console.warn(`[Worker] /share/download returned error: errno=${dlData.errno}, errmsg=${dlData.errmsg}`);
    } catch (dlErr) {
      console.warn("[Worker] /share/download resolution error:", dlErr.message);
    }
  }

  // Fallback to legacy proxy if mobile emulation failed
  console.warn("[Worker] Mobile emulation resolution failed. Swapping to legacy proxy...");
  const legacyResult = await tryLegacyProxy();
  if (legacyResult) return legacyResult;

  return { error: true, errno: -2, errmsg: "All resolution methods failed (emulation + legacy proxy)" };
}

// ─── Main Handler ──────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders({ "Access-Control-Max-Age": "86400" }) });
    }

    const reqUrl    = new URL(request.url);
    const mode      = reqUrl.searchParams.get("mode");
    const secretKey = env.STREAM_SECRET_KEY || "default_secret_key_change_me_!";

    // Verify signature for un-tokenized admin/backend endpoints
    if (mode === "test_html" || mode === "resolve_download" || mode === "resolve" || mode === "transfer") {
      const signature = request.headers.get("X-Signature") || reqUrl.searchParams.get("secret");
      if (signature !== secretKey) {
        return new Response(
          JSON.stringify({ error: true, errmsg: "Unauthorized: Invalid or missing stream signature" }),
          { status: 401, headers: corsHeaders({ "Content-Type": "application/json" }) }
        );
      }
    }

    // ── MODE: test_html — debug endpoint to see HTML fetched by Worker ────────
    if (mode === "test_html") {
      const surl = reqUrl.searchParams.get("surl");
      const ndus = request.headers.get("X-Terabox-Cookie") || reqUrl.searchParams.get("ndus") || reqUrl.searchParams.get("cookie") || "";
      if (!surl) return new Response("Missing surl", { status: 400 });
      const cookieStr = ndus ? `ndus=${ndus}; lang=en;` : `lang=en;`;
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
      const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${surl}`;
      try {
        const htmlRes = await fetch(sharePage, {
          headers: {
            "User-Agent": UA,
            "Cookie": cookieStr,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          },
          redirect: "follow"
        });
        const html = await htmlRes.text();
        return new Response(html, {
          headers: corsHeaders({ "Content-Type": "text/html; charset=utf-8" })
        });
      } catch (err) {
        return new Response(`Error: ${err.message}`, { status: 500 });
      }
    }

    // ── MODE: resolve_download — hybrid resolver (Vercel parses HTML, Worker resolves download) ──
    if (mode === "resolve_download") {
      const uk = reqUrl.searchParams.get("uk");
      const shareid = reqUrl.searchParams.get("shareid");
      const sign = reqUrl.searchParams.get("sign");
      const timestamp = reqUrl.searchParams.get("timestamp");
      const fid = reqUrl.searchParams.get("fid");
      const ndus = request.headers.get("X-Terabox-Cookie") || reqUrl.searchParams.get("ndus") || reqUrl.searchParams.get("cookie") || "";

      if (!uk || !shareid || !sign || !timestamp || !fid) {
        return new Response(JSON.stringify({ error: true, errmsg: "Missing parameters: uk/shareid/sign/timestamp/fid are required" }), {
          status: 400,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }

      const cookieStr = ndus ? `ndus=${ndus}; lang=en;` : `lang=en;`;
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
      const dlUrl = `https://www.teraboxapp.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;

      try {
        const dlRes = await fetch(dlUrl, {
          headers: {
            "User-Agent": UA,
            "Cookie": cookieStr,
            "Referer": "https://www.teraboxapp.com/",
            "Accept": "application/json"
          },
          redirect: "manual"
        });

        if (dlRes.status >= 300 && dlRes.status < 400) {
          const dlink = dlRes.headers.get("location") || "";
          if (dlink && !dlink.includes("/share/download")) {
            return new Response(JSON.stringify({ error: false, dlink }), {
              headers: corsHeaders({ "Content-Type": "application/json" })
            });
          }
          return new Response(JSON.stringify({ error: true, errmsg: "Redirected to share/download api endpoint instead of direct link" }), {
            headers: corsHeaders({ "Content-Type": "application/json" })
          });
        }

        const dlData = await dlRes.json().catch(() => ({}));
        if (dlData.errno === 0 && dlData.dlink && !dlData.dlink.includes("/share/download")) {
          return new Response(JSON.stringify({ error: false, dlink: dlData.dlink }), {
            headers: corsHeaders({ "Content-Type": "application/json" })
          });
        }

        return new Response(JSON.stringify({ error: true, errno: dlData.errno, errmsg: dlData.errmsg || "download failed", data: dlData }), {
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: true, errmsg: err.message }), {
          status: 500,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }
    }

    // ── MODE: resolve — resolve a share shorturl to dlink + metadata ──────────
    if (mode === "resolve") {
      const surl = reqUrl.searchParams.get("surl");
      const ndus = request.headers.get("X-Terabox-Cookie") || reqUrl.searchParams.get("ndus") || reqUrl.searchParams.get("cookie") || "";

      if (!surl) {
        return new Response(JSON.stringify({ error: true, errmsg: "Missing surl parameter" }), {
          status: 400,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }

      try {
        const result = await resolveShareLink(surl, ndus);
        const status = result.error ? 200 : 200; // always 200, error is in body
        return new Response(JSON.stringify(result), {
          status,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: true, errmsg: err.message }), {
          status: 500,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }
    }

    // ── MODE: transfer — copy a shared file to the active cookie's drive ────────
    if (mode === "transfer") {
      const shareid = reqUrl.searchParams.get("shareid");
      const fromUk = reqUrl.searchParams.get("from");
      const fid = reqUrl.searchParams.get("fid");
      const ndus = request.headers.get("X-Terabox-Cookie") || reqUrl.searchParams.get("ndus") || reqUrl.searchParams.get("cookie") || "";

      if (!shareid || !fromUk || !fid) {
        return new Response(JSON.stringify({ error: true, errmsg: "Missing shareid, from, or fid parameters" }), {
          status: 400,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }

      if (!ndus) {
        return new Response(JSON.stringify({ error: true, errmsg: "Missing ndus session cookie" }), {
          status: 400,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }

      try {
        const cookieStr = `ndus=${ndus}; lang=en;`;
        const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
        
        // 1. Fetch main page to get bdstoken
        console.log("[Worker Transfer] Fetching main page for bdstoken...");
        const mainRes = await fetch("https://www.terabox.com/main", {
          headers: {
            "User-Agent": UA,
            "Cookie": cookieStr
          }
        });
        const html = await mainRes.text();
        const bdstokenMatch = html.match(/\"bdstoken\"\:\"([a-zA-Z0-9]+)\"/i) || html.match(/bdstoken\s*=\s*['"]([a-zA-Z0-9]+)['"]/i);
        const bdstoken = bdstokenMatch ? bdstokenMatch[1] : "";
        console.log("[Worker Transfer] Found bdstoken:", bdstoken || "None");

        // 2. Call share/transfer POST endpoint
        const transferUrl = `https://www.1024tera.com/share/transfer?app_id=250528&web=1&channel=dubox&clienttype=0&bdstoken=${bdstoken}`;
        const params = new URLSearchParams();
        params.append("shareid", shareid);
        params.append("from", fromUk);
        params.append("to", "/");
        params.append("ondup", "newcopy");
        params.append("async", "1");
        params.append("fsidlist", `[${fid}]`);

        console.log("[Worker Transfer] Sending POST to transfer API...");
        const response = await fetch(transferUrl, {
          method: "POST",
          headers: {
            "Cookie": cookieStr,
            "User-Agent": UA,
            "Referer": `https://www.1024tera.com/sharing/link?surl=${shareid}`,
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Requested-With": "com.dubox.drive"
          },
          body: params.toString()
        });

        const data = await response.json().catch(() => ({}));
        console.log("[Worker Transfer] Response:", JSON.stringify(data));
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      } catch (err) {
        console.error("[Worker Transfer] Error:", err.message);
        return new Response(JSON.stringify({ error: true, errmsg: err.message }), {
          status: 500,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }
    }

    // ── MODE: geturl — resolve final CDN URL for direct browser playback ───────
    // Returns the final TeraBox CDN URL so the browser can play directly,
    // bypassing the Worker proxy entirely for maximum speed.
    if (mode === "geturl") {
      const token = reqUrl.searchParams.get("token");
      if (!token) {
        return new Response(JSON.stringify({ error: true, errmsg: "Missing token" }), {
          status: 400,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }

      try {
        const decrypted = await decryptToken(token, secretKey);
        let dlink = decrypted.dlink ? decrypted.dlink.trim().replace(/^http:\/\//i, 'https://') : null;
        let ndus = decrypted.ndus;
        const rawUrl = decrypted.rawUrl;

        // If no dlink, try to resolve from rawUrl via CF edge
        if (!dlink && rawUrl) {
          const shorturl = extractShortUrl(rawUrl);
          if (shorturl) {
            const edgeResult = await resolveShareLink(shorturl, ndus);
            if (!edgeResult.error && edgeResult.dlink) {
              dlink = edgeResult.dlink.trim().replace(/^http:\/\//i, 'https://');
            }
          }
        }

        if (!dlink) {
          return new Response(JSON.stringify({ error: true, errmsg: "Could not resolve dlink" }), {
            headers: corsHeaders({ "Content-Type": "application/json" })
          });
        }

        // Check metadata cache first (instant if already resolved)
        const cached = await getMetadataFromCacheOnly(dlink);
        if (cached?.finalUrl) {
          return new Response(JSON.stringify({ error: false, finalUrl: cached.finalUrl, totalSize: cached.totalSize, cached: true }), {
            headers: corsHeaders({ "Content-Type": "application/json", "Cache-Control": "no-store" })
          });
        }

        // Cache miss: resolve redirect chain with a tiny range probe
        const probeH = new Headers();
        probeH.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");
        probeH.set("Referer", getRefererForUrl(dlink));
        probeH.set("Range", "bytes=0-0");
        if (ndus) probeH.set("Cookie", `ndus=${ndus}; lang=en;`);

        const { response: probeRes, finalUrl } = await resolveUrl(dlink, probeH);

        if (!finalUrl || !probeRes || probeRes.status >= 400) {
          return new Response(JSON.stringify({ error: true, errmsg: "Could not resolve final CDN URL" }), {
            headers: corsHeaders({ "Content-Type": "application/json" })
          });
        }

        // Get total size from content-range
        let totalSize = 0;
        const cr = probeRes.headers.get("content-range");
        if (cr) { const m = cr.match(/\/(\d+)$/); if (m) totalSize = parseInt(m[1]); }

        // Cache resolved metadata for future requests (background)
        if (totalSize > 0) {
          ctx.waitUntil(saveMetadataToCache(dlink, finalUrl, totalSize));
        }

        return new Response(JSON.stringify({ error: false, finalUrl, totalSize, cached: false }), {
          headers: corsHeaders({ "Content-Type": "application/json", "Cache-Control": "no-store" })
        });

      } catch (err) {
        return new Response(JSON.stringify({ error: true, errmsg: err.message }), {
          status: 500,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }
    }


    const token = reqUrl.searchParams.get("token");

    if (!token) {
      return new Response("Missing token", { status: 400, headers: corsHeaders() });
    }

    try {
      // 1. Decrypt token and handle direct dlink or on-the-fly raw URL resolution
      const decrypted = await decryptToken(token, secretKey);
      let dlink = decrypted.dlink ? decrypted.dlink.trim().replace(/^http:\/\//i, 'https://') : decrypted.dlink;
      let ndus = decrypted.ndus;
      const rawUrl = decrypted.rawUrl;
      const videoId = decrypted.videoId;
      const backendUrl = decrypted.backendUrl; // Dynamic backend url passed by the API

      // Cache ID to map this video stream to cache
      const cacheId = videoId || (rawUrl ? extractShortUrl(rawUrl) : null);
      const dlinkCacheKeyStr = cacheId ? `https://resolved-dlink-rotation.local/${encodeURIComponent(cacheId)}` : null;

      // Save fresh dlink/ndus helper
      const saveDlinkToCache = async (freshDlink, freshNdus) => {
        if (!dlinkCacheKeyStr || !freshDlink) return;
        try {
          await caches.default.put(new Request(dlinkCacheKeyStr), new Response(JSON.stringify({ dlink: freshDlink, ndus: freshNdus }), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=7200" // Cache for 2 hours
            }
          }));
          console.log("[Worker Cache] Saved fresh dlink/ndus to cache for:", cacheId);
        } catch (err) {
          console.warn("[Worker Cache] Save failed:", err.message);
        }
      };

      // Check cache for fresh resolved dlink/ndus
      if (cacheId) {
        try {
          const cachedRes = await caches.default.match(new Request(dlinkCacheKeyStr));
          if (cachedRes) {
            const cachedData = await cachedRes.json();
            if (cachedData && cachedData.dlink) {
              console.log("[Worker Cache] Reusing cached fresh dlink/ndus for:", cacheId);
              dlink = cachedData.dlink;
              ndus = cachedData.ndus || ndus;
            }
          }
        } catch (err) {
          console.warn("[Worker Cache] Read failed:", err.message);
        }
      }

      // Helper function to force re-resolve the raw URL on the Vercel backend
      const forceResolveRawUrl = async () => {
        if (!rawUrl) throw new Error("No rawUrl available to re-resolve");
        console.log("[Worker] Force re-resolving raw URL:", rawUrl);
        const backendHost = backendUrl || "https://tera-stream-backend.vercel.app";
        let resolveApiUrl = `${backendHost}/api/video/resolve-internal?url=${encodeURIComponent(rawUrl)}&secret=${encodeURIComponent(secretKey)}&forceRefresh=true`;
        if (videoId) {
          resolveApiUrl += `&videoId=${encodeURIComponent(videoId)}`;
        }
        
        const resolveRes = await fetch(resolveApiUrl);
        const resolveData = await resolveRes.json();
        if (resolveRes.ok && resolveData.status === 'success' && resolveData.dlink) {
          const cleanDlink = resolveData.dlink.trim().replace(/^http:\/\//i, 'https://');
          const resolvedCookie = resolveData.activeCookie || ndus;
          
          if (dlinkCacheKeyStr) {
            ctx.waitUntil(saveDlinkToCache(cleanDlink, resolvedCookie));
          }
          
          return { dlink: cleanDlink, ndus: resolvedCookie };
        } else {
          throw new Error(resolveData.message || "Failed to force resolve raw URL via backend");
        }
      };

      if (!dlink && rawUrl) {
        const shorturl = extractShortUrl(rawUrl);
        if (shorturl) {
          console.log("[Worker] Resolving raw URL on-the-fly:", rawUrl);

          // ── STEP 1: Try direct CF-edge resolution first (bypasses Vercel/TeraBox IP blocks) ──
          // CF edge IPs are not blocked by TeraBox; Vercel server IPs often are.
          let edgeResolved = false;
          try {
            console.log("[Worker] Attempting direct CF edge resolution (bypass IP block)...");
            const edgeResult = await resolveShareLink(shorturl, ndus);
            if (!edgeResult.error && edgeResult.dlink) {
              dlink = edgeResult.dlink.trim().replace(/^http:\/\//i, 'https://');
              edgeResolved = true;
              console.log("[Worker] CF edge resolution SUCCESS. dlink obtained without Vercel.");
            } else {
              console.warn("[Worker] CF edge resolution failed:", edgeResult.errmsg, "— falling back to Vercel cookie pool...");
            }
          } catch (edgeErr) {
            console.warn("[Worker] CF edge resolution error:", edgeErr.message, "— falling back to Vercel cookie pool...");
          }

          // ── STEP 2: If CF-edge failed, fall back to Vercel resolve-internal (full cookie rotation pool) ──
          if (!edgeResolved) {
            const backendHost = backendUrl || "https://tera-stream-backend.vercel.app";
            let resolveApiUrl = `${backendHost}/api/video/resolve-internal?url=${encodeURIComponent(rawUrl)}&secret=${encodeURIComponent(secretKey)}`;
            if (videoId) {
              resolveApiUrl += `&videoId=${encodeURIComponent(videoId)}`;
            }

            let resolveData = null;
            let resolveOk = false;
            try {
              console.log("[Worker] Calling Vercel resolve-internal as fallback...");
              const resolveRes = await fetch(resolveApiUrl, { signal: AbortSignal.timeout(25000) });
              resolveData = await resolveRes.json().catch(() => ({}));
              resolveOk = resolveRes.ok;
            } catch (fetchErr) {
              console.error("[Worker] resolve-internal network error:", fetchErr.message);
              return new Response(
                JSON.stringify({ error: true, errmsg: `Backend unreachable: ${fetchErr.message}` }),
                { status: 503, headers: corsHeaders({ "Content-Type": "application/json", "Retry-After": "10" }) }
              );
            }

            if (resolveOk && resolveData && resolveData.status === 'success' && resolveData.dlink) {
              dlink = resolveData.dlink.trim().replace(/^http:\/\//i, 'https://');
              const resolvedCookie = resolveData.activeCookie;
              if (resolvedCookie) {
                ndus = resolvedCookie;
              }
            } else {
              // Both CF-edge and Vercel failed — all options exhausted
              const errMsg = resolveData?.message || resolveData?.errmsg || "All resolution strategies failed for this video link";
              console.error("[Worker] All resolution strategies exhausted. Final error:", errMsg);
              return new Response(
                JSON.stringify({ error: true, errmsg: errMsg }),
                { status: 503, headers: corsHeaders({ "Content-Type": "application/json", "Retry-After": "30" }) }
              );
            }
          }
        }
      }

      if (!dlink) return new Response("Missing dlink in token", { status: 400, headers: corsHeaders() });

      // ─── HLS Segment / Playlist Fast-Path ──────────────────────────────────
      const fileName = reqUrl.searchParams.get("file_name") || "";
      const isHls = fileName === "segment.ts" || fileName === "playlist.m3u8";
      if (isHls) {
        console.log(`[Worker] HLS Fast-path requested: ${fileName}`);
        const hlsHeaders = new Headers();
        hlsHeaders.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");
        hlsHeaders.set("Referer", getRefererForUrl(dlink));
        if (ndus) hlsHeaders.set("Cookie", `ndus=${ndus}; lang=en;`);
        const clientRange = request.headers.get("Range");
        if (clientRange) hlsHeaders.set("Range", clientRange);

        const response = await fetch(dlink, {
          headers: hlsHeaders,
          redirect: "follow"
        });

        const rh = new Headers(response.headers);
        Object.entries(corsHeaders()).forEach(([k, v]) => rh.set(k, v));
        if (fileName === "segment.ts") {
          rh.set("content-type", "video/mp2t");
        } else {
          rh.set("content-type", "application/x-mpegURL");
        }
        return new Response(response.body, { status: response.status, headers: rh });
      }

      // 2. Build TeraBox headers (Simulate Chrome browser)
      const teraH = new Headers();
      teraH.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");
      teraH.set("Accept", "*/*");
      teraH.set("Accept-Language", "en-US,en;q=0.9");
      teraH.set("Connection", "keep-alive");
      teraH.set("Sec-Ch-Ua", '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"');
      teraH.set("Sec-Ch-Ua-Mobile", "?0");
      teraH.set("Sec-Ch-Ua-Platform", '"Windows"');
      teraH.set("Sec-Fetch-Dest", "video");
      teraH.set("Sec-Fetch-Mode", "no-cors");
      teraH.set("Sec-Fetch-Site", "cross-site");
      teraH.set("Referer", getRefererForUrl(dlink));
      if (ndus) teraH.set("Cookie", `ndus=${ndus}; lang=en;`);

      const clientRange = request.headers.get("Range");

      // ── PATH A: Range request (seek / resume) ─────────────────────────────────
      if (clientRange) {
        const m          = clientRange.match(/bytes=(\d+)-(\d*)/);
        const seekStart  = m ? parseInt(m[1]) : 0;
        const seekEndRaw = m && m[2] ? parseInt(m[2]) : null;

        // Tiny probe (< 64 KB) — browser metadata check, pass through fast
        const isProbe = seekEndRaw !== null && (seekEndRaw - seekStart) < 65536;
        if (isProbe) {
          teraH.set("Range", clientRange);
          // Optimistically check cache to avoid redirect delay on metadata probe
          let targetUrl = dlink;
          try {
            const cacheKeyStr = `https://resolved-metadata-cache.local/${encodeURIComponent(cleanCacheKey(dlink))}`;
            const cached = await caches.default.match(new Request(cacheKeyStr));
            if (cached) {
              const data = await cached.json();
              if (data && data.finalUrl) targetUrl = data.finalUrl;
            }
          } catch (_) {}

          let { response, finalUrl } = await resolveUrl(targetUrl, teraH);
          
          const contentType = response?.headers.get("content-type") || "";
          let probeFailed = !response || response.status >= 400 || 
                            contentType.includes("text/html") || 
                            contentType.includes("application/json") || 
                            await isResponseErrorJson(response);
          if (probeFailed && rawUrl) {
            console.warn(`[Worker] Probe request failed. Retrying with fresh link...`);
            try {
              const fresh = await forceResolveRawUrl();
              dlink = fresh.dlink;
              ndus = fresh.ndus;
              teraH.set("Cookie", `ndus=${ndus}; lang=en;`);
              teraH.set("Referer", getRefererForUrl(dlink));
              const retryRes = await resolveUrl(dlink, teraH);
              response = retryRes.response;
              finalUrl = retryRes.finalUrl;
            } catch (retryErr) {
              console.error("[Worker] Probe fallback retry failed:", retryErr.message);
            }
          }

          const finalContentType = response?.headers.get("content-type") || "";
          let finalProbeFailed = !response || response.status >= 400 || 
                                 finalContentType.includes("text/html") || 
                                 finalContentType.includes("application/json") || 
                                 await isResponseErrorJson(response);
          if (finalProbeFailed) {
            return new Response(JSON.stringify({ error: true, errmsg: "TeraBox requires verification" }), {
              status: 503,
              headers: corsHeaders({ "Content-Type": "application/json" })
            });
          }

          const rh = new Headers(response.headers);
          Object.entries(corsHeaders({ "X-Final-URL": finalUrl })).forEach(([k, v]) => rh.set(k, v));
          rh.delete("content-disposition");
          if (!rh.get("content-type")?.startsWith("video/")) rh.set("content-type", "video/mp4");
          return new Response(response.body, { status: response.status, headers: rh });
        }

        // Check cache first for pre-resolved redirect URL to bypass redirect latency
        let metadata = await getMetadataFromCacheOnly(dlink);
        let finalUrl;
        let totalSize = 0;
        let sr;

        if (metadata) {
          finalUrl = metadata.finalUrl;
          totalSize = metadata.totalSize;

          // Cache HIT: direct pass-through using pre-resolved URL (avoids redirect latency)
          teraH.set("Range", clientRange);
          sr = await fetch(finalUrl, { headers: teraH });
        } else {
          // Cache MISS: Fetch from dlink directly (one request!), follow redirects
          console.log("[Metadata Cache] Cache MISS on range request. Resolving on-the-fly...");
          teraH.set("Range", clientRange);
          const resolveRes = await resolveUrl(dlink, teraH);
          sr = resolveRes.response;
          finalUrl = resolveRes.finalUrl;
          
          if (sr && sr.status < 400 && isResponseVideo(sr)) {
            // Get total size from content-range or content-length
            const cr = sr.headers.get("content-range");
            if (cr) {
              const tm = cr.match(/\/(\d+)$/);
              if (tm) totalSize = parseInt(tm[1]);
            }
            if (!totalSize) {
              const cl = sr.headers.get("content-length");
              if (cl) totalSize = parseInt(cl);
            }
            
            if (finalUrl && totalSize > 0) {
              ctx.waitUntil(saveMetadataToCache(dlink, finalUrl, totalSize));
            }
          }
        }

        let srFailed = !sr || sr.status >= 400 || await isResponseErrorJson(sr);
        if (srFailed && rawUrl) {
          console.warn(`[Worker] Range request failed. Retrying with fresh link...`);
          try {
            const fresh = await forceResolveRawUrl();
            dlink = fresh.dlink;
            ndus = fresh.ndus;
            teraH.set("Cookie", `ndus=${ndus}; lang=en;`);
            teraH.set("Referer", getRefererForUrl(dlink));
            teraH.set("Range", clientRange);
            
            // Re-fetch using fresh dlink
            const retryRes = await resolveUrl(dlink, teraH);
            sr = retryRes.response;
            finalUrl = retryRes.finalUrl;

            // Cache retry metadata if successful
            if (sr && sr.status < 400 && isResponseVideo(sr)) {
              let retryTotalSize = 0;
              const cr = sr.headers.get("content-range");
              if (cr) {
                const tm = cr.match(/\/(\d+)$/);
                if (tm) retryTotalSize = parseInt(tm[1]);
              }
              if (!retryTotalSize) {
                const cl = sr.headers.get("content-length");
                if (cl) retryTotalSize = parseInt(cl);
              }
              if (finalUrl && retryTotalSize > 0) {
                ctx.waitUntil(saveMetadataToCache(dlink, finalUrl, retryTotalSize));
              }
            }
          } catch (retryErr) {
            console.error("[Worker] Fallback retry failed:", retryErr.message);
          }
        }

        let finalSrFailed = !sr || sr.status >= 400 || await isResponseErrorJson(sr);
        if (finalSrFailed) {
          return new Response(JSON.stringify({ error: true, errmsg: "TeraBox requires verification" }), {
            status: 503,
            headers: corsHeaders({ "Content-Type": "application/json" })
          });
        }

        const srh = new Headers(sr.headers);
        Object.entries(corsHeaders({ "X-Final-URL": finalUrl })).forEach(([k, v]) => srh.set(k, v));
        srh.delete("content-disposition");
        if (!srh.get("content-type")?.startsWith("video/")) srh.set("content-type", "video/mp4");
        return new Response(sr.body, { status: sr.status, headers: srh });
      }

      // ── PATH B: Initial load (no Range) ───────────────────────────────────────
      // Step 1: Resolve redirects + get first chunk + total size — all in one request!
      const initH = new Headers(teraH);
      initH.set("Range", `bytes=0-${FIRST_CHUNK_BYTES - 1}`);
      let { response: initRes, finalUrl } = await resolveUrl(dlink, initH);

      // Check if expired / forbidden / JSON error / wrong content-type (HTML error page)
      const initContentType = initRes?.headers.get("content-type") || "";
      const initIsHtml = initContentType.includes("text/html") || initContentType.includes("application/json");
      let initFailed = !initRes || initRes.status >= 400 || initIsHtml || await isResponseErrorJson(initRes);
      if (initFailed && rawUrl) {
        console.warn(`[Worker] Initial request failed (status=${initRes?.status}, ct=${initContentType}). Retrying with fresh link...`);
        // Clear stale metadata cache for this dlink
        try {
          const cacheKeyStr = `https://resolved-metadata-cache.local/${encodeURIComponent(cleanCacheKey(dlink))}`;
          await caches.default.delete(new Request(cacheKeyStr));
          console.log("[Worker] Cleared stale metadata cache for expired dlink.");
        } catch (_) {}
        try {
          const fresh = await forceResolveRawUrl();
          dlink = fresh.dlink;
          ndus = fresh.ndus;
          teraH.set("Cookie", `ndus=${ndus}; lang=en;`);
          initH.set("Cookie", `ndus=${ndus}; lang=en;`);
          teraH.set("Referer", getRefererForUrl(dlink));
          initH.set("Referer", getRefererForUrl(dlink));
          const retryRes = await resolveUrl(dlink, initH);
          initRes = retryRes.response;
          finalUrl = retryRes.finalUrl;
        } catch (retryErr) {
          console.error("[Worker] Fallback retry failed:", retryErr.message);
        }
      }

      const finalInitCt = initRes?.headers.get("content-type") || "";
      let finalInitFailed = !initRes || initRes.status >= 400 || 
        finalInitCt.includes("text/html") || finalInitCt.includes("application/json") ||
        await isResponseErrorJson(initRes);
      if (finalInitFailed) {
        console.error(`[Worker] Stream init definitively failed. Status=${initRes?.status}, ContentType=${finalInitCt}`);
        return new Response(JSON.stringify({ error: true, errmsg: "Stream unavailable: TeraBox returned non-video response. Link may be expired." }), {
          status: 503,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }

      let totalSize = 0;
      const initCR = initRes.headers.get("content-range");
      if (initCR) { const im = initCR.match(/\/(\d+)$/); if (im) totalSize = parseInt(im[1]); }
      if (!totalSize) {
        const cl = initRes.headers.get("content-length");
        if (cl) totalSize = parseInt(cl);
      }

      // Pre-cache resolved metadata in background for instant seeking
      if (finalUrl && totalSize > 0) {
        ctx.waitUntil(saveMetadataToCache(dlink, finalUrl, totalSize));
      }

      const rh = new Headers();
      Object.entries(corsHeaders({ "X-Final-URL": finalUrl, "X-Turbo": totalSize >= MIN_TURBO_BYTES ? "enabled" : "disabled" }))
        .forEach(([k, v]) => rh.set(k, v));
      rh.set("content-type",  "video/mp4");
      rh.set("accept-ranges", "bytes");
      rh.delete("content-disposition");

      if (totalSize >= MIN_TURBO_BYTES) {
        // Start streaming initRes (chunk 0) now, kick off pre-fetching for subsequent chunks progressively
        const stream = await streamPipeline(finalUrl, teraH, 0, totalSize - 1, Promise.resolve(initRes));
        rh.set("content-length", String(totalSize));
        return new Response(stream, { status: 200, headers: rh });

      } else {
        // Small file: direct stream from initRes (no turbo needed)
        if (totalSize) rh.set("content-length", String(totalSize));
        return new Response(initRes.body, { status: initRes.status, headers: rh });
      }

    } catch (err) {
      console.error("[Worker] Fatal:", err.message);
      return new Response(
        JSON.stringify({ error: true, errmsg: err.message }),
        { status: 500, headers: corsHeaders({ "Content-Type": "application/json" }) }
      );
    }
  },
};
