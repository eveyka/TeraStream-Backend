const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const https = require('https');
const http = require('http');

const app = express();
const PORT = process.env.PORT || 8080;

// AES Decryption configurations matching your main backend
const SECRET = process.env.STREAM_SECRET_KEY || 'default_secret_key_change_me_!';
const ENCRYPTION_KEY = crypto.createHash('sha256').update(SECRET).digest();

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

// Global agent configurations with keep-alive
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 100 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 100 });

// Buffer Size configurations (5 MB per chunk)
const CHUNK_SIZE = 5 * 1024 * 1024; 
const PREFETCH_CHUNKS = 3; // How many chunks to prefetch ahead

// In-Memory Cache for active streaming sessions
// Format: { sessionKey: { chunkIndex: Buffer, lastAccess: timestamp } }
const cache = {};

// Clean cache periodically to avoid memory leaks
setInterval(() => {
  const now = Date.now();
  Object.keys(cache).forEach(sessionKey => {
    if (now - cache[sessionKey].lastAccess > 60000) { // Clean after 60s idle
      delete cache[sessionKey];
      console.log(`[Cache Cleanup] Disposed session: ${sessionKey}`);
    }
  });
}, 30000);

/**
 * Downloads a specific range of the video from TeraBox
 */
async function fetchVideoRange(url, cookie, start, end) {
  const isHttps = url.startsWith('https:');
  const response = await axios.get(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Referer': 'https://www.terabox.com/',
      'Cookie': cookie ? `ndus=${cookie};` : '',
      'Range': `bytes=${start}-${end}`
    },
    responseType: 'arraybuffer',
    httpsAgent: isHttps ? httpsAgent : undefined,
    httpAgent: !isHttps ? httpAgent : undefined,
    timeout: 30000
  });
  return Buffer.from(response.data);
}

/**
 * Trigger parallel pre-fetching of future chunks
 */
function prefetchAhead(url, cookie, sessionKey, startChunkIndex, totalSize) {
  const session = cache[sessionKey];
  if (!session) return;

  for (let i = 1; i <= PREFETCH_CHUNKS; i++) {
    const targetChunkIndex = startChunkIndex + i;
    const startByte = targetChunkIndex * CHUNK_SIZE;
    if (startByte >= totalSize) break; // End of file

    const endByte = Math.min(totalSize - 1, (targetChunkIndex + 1) * CHUNK_SIZE - 1);

    // If already downloading or cached, skip
    if (session[targetChunkIndex]) continue;

    session[targetChunkIndex] = { status: 'loading', promise: null };
    
    console.log(`[Prefetch] Chunk ${targetChunkIndex} (${startByte}-${endByte}) queued for session ${sessionKey}`);

    session[targetChunkIndex].promise = fetchVideoRange(url, cookie, startByte, endByte)
      .then(buffer => {
        session[targetChunkIndex] = { status: 'ready', data: buffer };
        console.log(`[Prefetch] Chunk ${targetChunkIndex} completed & cached.`);
      })
      .catch(err => {
        delete session[targetChunkIndex]; // Retry on next request
        console.error(`[Prefetch Error] Chunk ${targetChunkIndex} failed:`, err.message);
      });
  }
}

app.get(['/', '/stream'], async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).send("Token is required");

  let dlink = "";
  let ndus = "";

  try {
    const decrypted = decryptStreamToken(token);
    const parsed = JSON.parse(decrypted);
    dlink = parsed.dlink;
    ndus = parsed.ndus;
  } catch (err) {
    return res.status(400).send("Invalid stream token");
  }

  // Generate unique session key for cache
  const sessionKey = crypto.createHash('md5').update(dlink).digest('hex');
  if (!cache[sessionKey]) {
    cache[sessionKey] = { lastAccess: Date.now() };
  }
  cache[sessionKey].lastAccess = Date.now();

  // 1. Fetch HEAD to get content-length/total size of the video
  let totalSize = 0;
  let contentType = 'video/mp4';
  try {
    const headRes = await axios.head(dlink, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.terabox.com/',
        'Cookie': ndus ? `ndus=${ndus};` : ''
      }
    });
    totalSize = parseInt(headRes.headers['content-length'] || '0');
    contentType = headRes.headers['content-type'] || 'video/mp4';
  } catch (err) {
    console.warn("[HEAD Error] Fallback to GET range 0-0:", err.message);
    try {
      const sizeRes = await axios.get(dlink, {
        headers: {
          'Range': 'bytes=0-0',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Referer': 'https://www.terabox.com/',
          'Cookie': ndus ? `ndus=${ndus};` : ''
        }
      });
      const contentRange = sizeRes.headers['content-range'];
      if (contentRange) {
        totalSize = parseInt(contentRange.split('/')[1]);
      }
      contentType = sizeRes.headers['content-type'] || 'video/mp4';
    } catch (_) {
      return res.status(500).send("Could not retrieve file metadata from TeraBox");
    }
  }

  // Handle standard HTTP Range request (non-video parsing or segment fetches)
  const rangeHeader = req.headers.range;
  if (!rangeHeader) {
    console.log(`[Full Fetch Request] URL: ${dlink}`);
    try {
      const isHttps = dlink.startsWith('https:');
      const response = await axios.get(dlink, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Referer': 'https://www.terabox.com/',
          'Cookie': ndus ? `ndus=${ndus};` : ''
        },
        responseType: 'arraybuffer',
        httpsAgent: isHttps ? httpsAgent : undefined,
        httpAgent: !isHttps ? httpAgent : undefined,
        timeout: 15000
      });

      res.writeHead(200, {
        'Content-Length': response.data.length,
        'Content-Type': response.headers['content-type'] || 'text/html',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'X-Final-URL',
        'X-Final-URL': response.request?.res?.responseUrl || dlink
      });
      return res.end(Buffer.from(response.data));
    } catch (err) {
      console.error("[Full Fetch Error]:", err.message);
      return res.status(500).send("Error fetching content");
    }
  }

  const parts = rangeHeader.replace(/bytes=/, "").split("-");
  const start = parseInt(parts[0], 10);
  const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

  if (start >= totalSize || end >= totalSize) {
    res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
    return res.end();
  }

  // Determine current chunk index
  const startChunkIndex = Math.floor(start / CHUNK_SIZE);
  const endChunkIndex = Math.floor(end / CHUNK_SIZE);

  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${totalSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*'
  });

  console.log(`[Stream Request] Range: ${start}-${end} (Chunks: ${startChunkIndex} to ${endChunkIndex})`);

  // Stream data to the client chunk by chunk
  try {
    for (let index = startChunkIndex; index <= endChunkIndex; index++) {
      const session = cache[sessionKey];
      if (!session) break; // Connection closed or cleared

      // Start prefetching future chunks in background
      prefetchAhead(dlink, ndus, sessionKey, index, totalSize);

      let chunkData;

      if (session[index] && session[index].status === 'ready') {
        // Cache Hit
        console.log(`[Cache Hit] Serving Chunk ${index} from memory`);
        chunkData = session[index].data;
      } else if (session[index] && session[index].status === 'loading') {
        // Await background prefetch promise
        console.log(`[Cache Wait] Awaiting prefetch for Chunk ${index}...`);
        await session[index].promise;
        chunkData = session[index].data;
      } else {
        // Cache Miss: Fetch synchronously
        console.log(`[Cache Miss] Fetching Chunk ${index} synchronously...`);
        const chunkStart = index * CHUNK_SIZE;
        const chunkEnd = Math.min(totalSize - 1, (index + 1) * CHUNK_SIZE - 1);
        chunkData = await fetchVideoRange(dlink, ndus, chunkStart, chunkEnd);
        
        // Cache it for quick seek rewinds
        session[index] = { status: 'ready', data: chunkData };
      }

      // Calculate slices inside this chunk for this specific range request
      const chunkOffsetStart = index * CHUNK_SIZE;
      const readStart = Math.max(0, start - chunkOffsetStart);
      const readEnd = Math.min(CHUNK_SIZE, end - chunkOffsetStart + 1);

      const bufferSlice = chunkData.slice(readStart, readEnd);
      res.write(bufferSlice);
    }
    res.end();
  } catch (err) {
    console.error("[Stream Error] Pipe interrupted:", err.message);
    if (!res.headersSent) {
      res.status(500).send("Stream error");
    }
  }
});

app.listen(PORT, () => {
  console.log(`=== Multi-Threaded Prefetching Proxy Server running on port ${PORT} ===`);
});
