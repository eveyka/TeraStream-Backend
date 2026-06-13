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
const FIRST_CHUNK_BYTES = 1.5 * 1024 * 1024;    // 1.5 MB — smaller first chunk for hyper speed playback start
const MIN_TURBO_BYTES   = 2 * 1024 * 1024;      // Files > 2 MB use turbo
const CACHE_TTL         = 28800;                 // 8 hours (TeraBox link validity)
const MAX_REDIRECTS     = 5;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Authorization, Content-Type, X-Requested-With",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, X-Final-URL, X-Turbo",
    ...extra,
  };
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

/**
 * TURBO PIPELINE: 
 * 1. Fetch chunk 0 first → gives us data + total size from Content-Range
 * 2. Start chunks 1-(N-1) in parallel IMMEDIATELY while streaming chunk 0 to client
 * 3. After chunk 0 finishes streaming, wait for rest (already in-flight) and stream them
 *
 * Result: Client receives first bytes with ZERO extra probe latency,
 * while all other chunks are downloaded simultaneously.
 */
async function turboPipeline(finalUrl, teraHeaders, rangeStart, rangeEnd, totalSize) {
  // Chunk 0: rangeStart → rangeStart + FIRST_CHUNK_BYTES - 1
  const chunk0End = Math.min(rangeEnd, rangeStart + FIRST_CHUNK_BYTES - 1);

  // Kick off chunk 0 immediately
  const chunk0Promise = fetchRange(finalUrl, teraHeaders, rangeStart, chunk0End);

  // Calculate remaining chunks (1 to TURBO_CHUNKS-1) and start them in parallel
  const remaining = rangeEnd - chunk0End;
  let restPromises = [];
  if (remaining > 0) {
    const restChunks   = TURBO_CHUNKS - 1;
    const restChunkSz  = Math.ceil(remaining / restChunks);
    restPromises = Array.from({ length: restChunks }, (_, i) => {
      const s = chunk0End + 1 + i * restChunkSz;
      const e = Math.min(rangeEnd, chunk0End + 1 + (i + 1) * restChunkSz - 1);
      if (s > rangeEnd) return null;
      return fetchRange(finalUrl, teraHeaders, s, e);
    }).filter(Boolean);
  }

  // Await chunk 0 (should be fast — it's already fetching)
  const chunk0Res = await chunk0Promise;

  // Create a streaming pipeline
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();

  (async () => {
    try {
      // Stream chunk 0 to client IMMEDIATELY
      const r0 = chunk0Res.body.getReader();
      while (true) {
        const { done, value } = await r0.read();
        if (done) break;
        await writer.write(value);
      }

      // By now, rest chunks have been downloading in parallel — await + stream them
      if (restPromises.length > 0) {
        const restResps = await Promise.all(restPromises);
        for (const res of restResps) {
          if (!res) continue;
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            await writer.write(value);
          }
        }
      }
    } catch (e) {
      console.error("[Turbo] Pipeline error:", e.message);
    } finally {
      await writer.close().catch(() => {});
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
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  // Step 1: Fetch the share page HTML from 1024tera.com (works from CF edge)
  const sharePage = `https://www.1024tera.com/sharing/link?surl=${shorturl}`;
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

  // Extract jsToken
  let jsToken = "";
  const fn1 = html.match(/fn%28%22([^%]+)%22%29/);
  const fn2 = html.match(/fn\("([^"]+)"\)/);
  if (fn1) jsToken = fn1[1];
  else if (fn2) jsToken = fn2[1];

  // Extract sign/timestamp/uk from og:image meta
  let sign = "", timestamp = "", uk = "";
  const ogMatch = html.match(/property="og:image" content="([^"]+)"/);
  if (ogMatch) {
    try {
      const u = new URL(ogMatch[1].replace(/&amp;/g, "&"));
      sign = u.searchParams.get("sign") || "";
      timestamp = u.searchParams.get("time") || "";
      uk = u.searchParams.get("vuk") || "";
    } catch (_) {}
  }

  // Step 2: Get share list — works on CF edge (errno: 0), no jsToken needed for basic data
  let listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
  if (jsToken) listUrl += `&web=1&channel=0&jsToken=${encodeURIComponent(jsToken)}`;

  const listRes = await fetch(listUrl, {
    headers: {
      "User-Agent": UA,
      "Cookie": cookieStr,
      "Referer": sharePage,
      "Accept": "application/json"
    }
  });
  const listData = await listRes.json();

  const errno = listData.errno ?? listData.code ?? -1;
  if (errno !== 0) {
    return { error: true, errno, errmsg: listData.errmsg || "share list failed", data: listData };
  }

  const fileList = listData.list || [];
  if (fileList.length === 0) {
    return { error: true, errno: -1, errmsg: "No files found in share" };
  }

  const shareid = String(listData.shareid || listData.share_id || "");
  const ukVal   = String(listData.uk || uk || "");
  const tsVal   = String(listData.server_time || timestamp || "");

  // Find first video file
  const videoExts = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".3gp", ".m4v", ".ts", ".wmv"];
  let file = fileList.find(f => videoExts.some(e => (f.server_filename || "").toLowerCase().endsWith(e)));
  if (!file) file = fileList[0];

  const fid = String(file.fs_id || file.fid || "");

  // If dlink already present, return it directly (premium accounts may return it)
  if (file.dlink) {
    return {
      error: false,
      title: file.server_filename,
      size: file.size,
      thumbnail: file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "",
      dlink: file.dlink,
      fs_id: fid,
      shareid, uk: ukVal, sign, timestamp: tsVal
    };
  }

  // Step 3: Get dlink via /share/download (works from CF edge with valid sign)
  if (sign && shareid && ukVal && fid) {
    const dlUrl = `https://www.1024tera.com/share/download?app_id=250528&uk=${ukVal}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${tsVal}&fid_list=[${fid}]&primaryid=${fid}&web=1`;

    const dlRes = await fetch(dlUrl, {
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Referer": sharePage,
        "Accept": "application/json"
      },
      redirect: "manual"
    });

    if (dlRes.status >= 300 && dlRes.status < 400) {
      // Got a redirect — that IS the dlink!
      const dlink = dlRes.headers.get("location") || "";
      return {
        error: false,
        title: file.server_filename,
        size: file.size,
        thumbnail: file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "",
        dlink,
        fs_id: fid,
        shareid, uk: ukVal, sign, timestamp: tsVal
      };
    }

    const dlData = await dlRes.json().catch(() => ({}));
    const dlErrno = dlData.errno ?? dlData.code ?? -1;

    if (dlErrno === 0 && dlData.dlink) {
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

    // Download failed — return metadata without dlink for fallback handling
    return {
      error: true,
      errno: dlErrno,
      errmsg: dlData.errmsg || "share/download failed",
      details: dlData,
      // Still return file metadata for other uses
      title: file.server_filename,
      size: file.size,
      thumbnail: file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "",
      fs_id: fid,
      shareid, uk: ukVal, sign, timestamp: tsVal
    };
  }

  return { error: true, errno: -2, errmsg: "Missing sign/shareid/uk/fid to get dlink" };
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

    // ── MODE: test_html — debug endpoint to see HTML fetched by Worker ────────
    if (mode === "test_html") {
      const surl = reqUrl.searchParams.get("surl");
      const ndus = reqUrl.searchParams.get("ndus") || reqUrl.searchParams.get("cookie") || "";
      if (!surl) return new Response("Missing surl", { status: 400 });
      const cookieStr = ndus ? `ndus=${ndus}; lang=en;` : `lang=en;`;
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
      const sharePage = `https://www.1024tera.com/sharing/link?surl=${surl}`;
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
      const ndus = reqUrl.searchParams.get("ndus") || reqUrl.searchParams.get("cookie") || "";

      if (!uk || !shareid || !sign || !timestamp || !fid) {
        return new Response(JSON.stringify({ error: true, errmsg: "Missing parameters: uk/shareid/sign/timestamp/fid are required" }), {
          status: 400,
          headers: corsHeaders({ "Content-Type": "application/json" })
        });
      }

      const cookieStr = ndus ? `ndus=${ndus}; lang=en;` : `lang=en;`;
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
      const dlUrl = `https://www.1024tera.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;

      try {
        const dlRes = await fetch(dlUrl, {
          headers: {
            "User-Agent": UA,
            "Cookie": cookieStr,
            "Referer": "https://www.1024tera.com/",
            "Accept": "application/json"
          },
          redirect: "manual"
        });

        if (dlRes.status >= 300 && dlRes.status < 400) {
          const dlink = dlRes.headers.get("location") || "";
          return new Response(JSON.stringify({ error: false, dlink }), {
            headers: corsHeaders({ "Content-Type": "application/json" })
          });
        }

        const dlData = await dlRes.json().catch(() => ({}));
        if (dlData.errno === 0 && dlData.dlink) {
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
      const ndus = reqUrl.searchParams.get("ndus") || reqUrl.searchParams.get("cookie") || "";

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

    const token = reqUrl.searchParams.get("token");

    if (!token) {
      return new Response("Missing token", { status: 400, headers: corsHeaders() });
    }

    try {
      // 1. Decrypt token
      const { dlink, ndus } = await decryptToken(token, secretKey);
      if (!dlink) return new Response("Missing dlink in token", { status: 400, headers: corsHeaders() });

      // 2. Build TeraBox headers
      const teraH = new Headers();
      teraH.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");
      teraH.set("Referer",    "https://www.terabox.com/");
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
          const { response, finalUrl } = await resolveUrl(dlink, teraH);
          const rh = new Headers(response.headers);
          Object.entries(corsHeaders({ "X-Final-URL": finalUrl })).forEach(([k, v]) => rh.set(k, v));
          rh.delete("content-disposition");
          if (!rh.get("content-type")?.startsWith("video/")) rh.set("content-type", "video/mp4");
          return new Response(response.body, { status: response.status, headers: rh });
        }

        // Large seek → resolve final URL, then turbo-fetch from seekStart
        // We use a tiny range to get final URL + total size without downloading data
        const probeH = new Headers(teraH);
        probeH.set("Range", `bytes=${seekStart}-${seekStart}`);
        const { response: probeRes, finalUrl } = await resolveUrl(dlink, probeH);

        let totalSize = 0;
        const cr = probeRes.headers.get("content-range");
        if (cr) { const tm = cr.match(/\/(\d+)$/); if (tm) totalSize = parseInt(tm[1]); }

        const seekEnd  = seekEndRaw !== null ? seekEndRaw : (totalSize > 0 ? totalSize - 1 : seekStart + FIRST_CHUNK_BYTES);
        const seekSize = seekEnd - seekStart + 1;

        if (seekSize >= MIN_TURBO_BYTES && totalSize > 0) {
          const stream = await turboPipeline(finalUrl, teraH, seekStart, seekEnd, totalSize);
          const sh = new Headers();
          Object.entries(corsHeaders({ "X-Final-URL": finalUrl, "X-Turbo": "seek" })).forEach(([k, v]) => sh.set(k, v));
          sh.set("content-type",   "video/mp4");
          sh.set("accept-ranges",  "bytes");
          sh.set("content-range",  `bytes ${seekStart}-${seekEnd}/${totalSize}`);
          sh.set("content-length", String(seekSize));
          return new Response(stream, { status: 206, headers: sh });
        }

        // Fallback: small seek, direct pass-through
        teraH.set("Range", clientRange);
        const { response: sr, finalUrl: sf } = await resolveUrl(dlink, teraH);
        const srh = new Headers(sr.headers);
        Object.entries(corsHeaders({ "X-Final-URL": sf })).forEach(([k, v]) => srh.set(k, v));
        srh.delete("content-disposition");
        if (!srh.get("content-type")?.startsWith("video/")) srh.set("content-type", "video/mp4");
        return new Response(sr.body, { status: sr.status, headers: srh });
      }

      // ── PATH B: Initial load (no Range) ───────────────────────────────────────
      // Step 1: Resolve redirects + get first chunk + total size — all in one request!
      const initH = new Headers(teraH);
      initH.set("Range", `bytes=0-${FIRST_CHUNK_BYTES - 1}`);
      const { response: initRes, finalUrl } = await resolveUrl(dlink, initH);

      let totalSize = 0;
      const initCR = initRes.headers.get("content-range");
      if (initCR) { const im = initCR.match(/\/(\d+)$/); if (im) totalSize = parseInt(im[1]); }
      if (!totalSize) {
        const cl = initRes.headers.get("content-length");
        if (cl) totalSize = parseInt(cl);
      }

      const rh = new Headers();
      Object.entries(corsHeaders({ "X-Final-URL": finalUrl, "X-Turbo": totalSize >= MIN_TURBO_BYTES ? "enabled" : "disabled" }))
        .forEach(([k, v]) => rh.set(k, v));
      rh.set("content-type",  "video/mp4");
      rh.set("accept-ranges", "bytes");
      rh.delete("content-disposition");

      if (totalSize >= MIN_TURBO_BYTES) {
        // TURBO: Start streaming initRes (chunk 0) now, kick off chunks 1-15 in parallel
        const chunk0End = Math.min(totalSize - 1, FIRST_CHUNK_BYTES - 1);
        const remaining = totalSize - 1 - chunk0End;

        // Start rest chunks in parallel RIGHT NOW while we set up streaming
        const restChunks  = TURBO_CHUNKS - 1;
        const restChunkSz = remaining > 0 ? Math.ceil(remaining / restChunks) : 0;
        const restPromises = remaining > 0
          ? Array.from({ length: restChunks }, (_, i) => {
              const s = chunk0End + 1 + i * restChunkSz;
              const e = Math.min(totalSize - 1, chunk0End + 1 + (i + 1) * restChunkSz - 1);
              if (s >= totalSize) return null;
              return fetchRange(finalUrl, teraH, s, e);
            }).filter(Boolean)
          : [];

        // Create pipeline — stream chunk 0 immediately
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();

        (async () => {
          try {
            // Pipe chunk 0 (initRes) to client immediately
            const r0 = initRes.body.getReader();
            while (true) {
              const { done, value } = await r0.read();
              if (done) break;
              await writer.write(value);
            }
            // Pipe remaining chunks (already downloading in background)
            if (restPromises.length > 0) {
              const resps = await Promise.all(restPromises);
              for (const res of resps) {
                if (!res) continue;
                const reader = res.body.getReader();
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  await writer.write(value);
                }
              }
            }
          } catch (e) {
            console.error("[Turbo Init] Error:", e.message);
          } finally {
            await writer.close().catch(() => {});
          }
        })();

        rh.set("content-length", String(totalSize));
        return new Response(readable, { status: 200, headers: rh });

      } else {
        // Small file: direct stream from initRes (no turbo needed)
        if (totalSize) rh.set("content-length", String(totalSize));
        return new Response(initRes.body, { status: initRes.status, headers: rh });
      }

    } catch (err) {
      console.error("[Worker] Fatal:", err.message);
      return new Response(`Error: ${err.message}`, { status: 500, headers: corsHeaders() });
    }
  },
};
