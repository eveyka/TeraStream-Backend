/**
 * TeraStream - Cloudflare Worker Video Stream Proxy (TURBO MODE v2)
 *
 * Optimizations over v1:
 * - NO separate probe request: first chunk fetch gives size + data simultaneously
 * - INSTANT streaming: client receives data from chunk 0 immediately while
 *   chunks 1-15 are still being fetched in parallel in the background
 * - Smart seek: same pipeline applied to Range (seek) requests
 *
 * Setup:
 * 1. Create a Cloudflare Worker and paste this code.
 * 2. Settings → Variables → Add:
 *    STREAM_SECRET_KEY = JupiterBaniaSecure472Key
 * 3. Deploy and set STREAM_PROXY_URL in your Vercel backend.
 */

// ─── Config ────────────────────────────────────────────────────────────────────
const TURBO_CHUNKS      = 16;                    // Parallel connections
const FIRST_CHUNK_BYTES = 4 * 1024 * 1024;      // 4 MB — first chunk for instant playback start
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

// ─── Main Handler ──────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders({ "Access-Control-Max-Age": "86400" }) });
    }

    const reqUrl    = new URL(request.url);
    const token     = reqUrl.searchParams.get("token");
    const secretKey = env.STREAM_SECRET_KEY || "default_secret_key_change_me_!";
    const isDownload = reqUrl.searchParams.get("download") === "true";
    const fileName  = reqUrl.searchParams.get("file_name") || "video.mp4";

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
          if (isDownload) {
            rh.set("content-type", "application/octet-stream");
            rh.set("content-disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
          } else {
            rh.delete("content-disposition");
            if (!rh.get("content-type")?.startsWith("video/")) rh.set("content-type", "video/mp4");
          }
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
          if (isDownload) {
            sh.set("content-type", "application/octet-stream");
            sh.set("content-disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
          } else {
            sh.set("content-type", "video/mp4");
          }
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
        if (isDownload) {
          srh.set("content-type", "application/octet-stream");
          srh.set("content-disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
        } else {
          srh.delete("content-disposition");
          if (!srh.get("content-type")?.startsWith("video/")) srh.set("content-type", "video/mp4");
        }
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
      if (isDownload) {
        rh.set("content-type", "application/octet-stream");
        rh.set("content-disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
      } else {
        rh.set("content-type", "video/mp4");
        rh.delete("content-disposition");
      }
      rh.set("accept-ranges", "bytes");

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
