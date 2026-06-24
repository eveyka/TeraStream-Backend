require('dotenv').config();
const admin = require('firebase-admin');
const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const { parseTeraBoxLink } = require('../src/utils/terabox');
const { fetchAndRewritePlaylist } = require('../src/utils/hls');
const axios = require('axios');

async function testHls(bypassWorker = false) {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const ndus = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";

  console.log("=== STEP 1: Resolving share link metadata ===");
  let parsedData;
  try {
    parsedData = await parseTeraBoxLink(shorturl, ndus);
    console.log("✅ Share link resolved successfully.");
    console.log("parsedData:", JSON.stringify(parsedData, null, 2));
    console.log(`   Title: ${parsedData.title}`);
    console.log(`   Size: ${parsedData.size}`);
  } catch (err) {
    console.error("❌ Failed to resolve share link:", err.message);
    return;
  }

  console.log("\n=== STEP 2: Fetching and rewriting HLS playlist ===");
  let rewrittenPlaylist;
  const workerPool = require('../src/utils/workerPool');
  const oldUrl = process.env.STREAM_PROXY_URL;
  const oldUrl2 = process.env.STREAM_PROXY_URL_2;
  const oldUrl3 = process.env.STREAM_PROXY_URL_3;

  try {
    if (bypassWorker) {
      console.log("⚠️ Bypassing Cloudflare Workers for playlist fetch (Local IP Mode)...");
      delete process.env.STREAM_PROXY_URL;
      delete process.env.STREAM_PROXY_URL_2;
      delete process.env.STREAM_PROXY_URL_3;
      workerPool.initPool();
    }

    rewrittenPlaylist = await fetchAndRewritePlaylist(parsedData, "M3U8_AUTO_360", ndus, "http", "localhost:3000");
    console.log("✅ HLS playlist fetched and rewritten successfully.");
    console.log("--- Playlist Snippet (first 400 chars) ---");
    console.log(rewrittenPlaylist.substring(0, 450));
    console.log("-----------------------------------------");

    if (bypassWorker) {
      // Restore env
      process.env.STREAM_PROXY_URL = oldUrl;
      process.env.STREAM_PROXY_URL_2 = oldUrl2;
      process.env.STREAM_PROXY_URL_3 = oldUrl3;
      workerPool.initPool();
    }
  } catch (err) {
    console.error("❌ Failed to fetch/rewrite HLS playlist:", err.message);
    // Restore env if it failed
    if (bypassWorker) {
      process.env.STREAM_PROXY_URL = oldUrl;
      process.env.STREAM_PROXY_URL_2 = oldUrl2;
      process.env.STREAM_PROXY_URL_3 = oldUrl3;
      workerPool.initPool();
    }
    return;
  }

  // Extract the first segment URL
  const lines = rewrittenPlaylist.split('\n');
  const segmentUrl = lines.find(l => l.trim().startsWith('http'));
  if (!segmentUrl) {
    console.error("❌ No segment URL found in the playlist!");
    return;
  }

  if (bypassWorker) {
    console.log(`\n=== STEP 3: Decrypting token and requesting raw segment directly ===`);
    console.log(`Segment Proxy URL: ${segmentUrl}`);
    try {
      const { decryptStreamToken } = require('../src/utils/terabox');
      const u = new URL(segmentUrl);
      const token = u.searchParams.get("token");
      const decrypted = decryptStreamToken(token);
      const payload = JSON.parse(decrypted);
      const rawDlink = payload.dlink;
      console.log(`✅ Raw segment download link: ${rawDlink}`);

      const start = Date.now();
      const res = await axios.get(rawDlink, {
        timeout: 25000,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Referer": "https://www.terabox.com/",
          "Cookie": `ndus=${ndus}; lang=en;`,
          "Range": "bytes=0-102400"
        },
        maxRedirects: 5,
        responseType: 'stream'
      });

      console.log(`✅ Segment response status: ${res.status}`);
      console.log(`✅ Segment response headers:`, JSON.stringify(res.headers, null, 2));
      console.log(`✅ Requested in ${Date.now() - start}ms`);
      
      res.data.on('data', (chunk) => {
        console.log(`✅ Received segment data chunk of size: ${chunk.length} bytes`);
        res.data.destroy();
        process.exit(0);
      });
    } catch (err) {
      console.error("❌ Segment request failed:", err.message);
      process.exit(1);
    }
  } else {
    console.log(`\n=== STEP 3: Requesting first HLS segment from Worker ===`);
    console.log(`Segment URL: ${segmentUrl}`);
    try {
      const start = Date.now();
      const res = await axios.get(segmentUrl, {
        timeout: 25000,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept": "*/*"
        },
        maxRedirects: 0,
        validateStatus: (s) => true,
        responseType: 'stream'
      });

      console.log(`✅ Segment response status: ${res.status}`);
      console.log(`✅ Segment response headers:`, JSON.stringify(res.headers, null, 2));
      console.log(`✅ Requested in ${Date.now() - start}ms`);
      
      res.data.on('data', (chunk) => {
        console.log(`✅ Received segment data chunk of size: ${chunk.length} bytes`);
        res.data.destroy();
        process.exit(0);
      });
    } catch (err) {
      console.error("❌ Segment request failed:", err.message);
      process.exit(1);
    }
  }
}

// Set this to true to test locally without worker proxy, or false for end-to-end worker testing
const bypassForDiagnostics = false;
testHls(bypassForDiagnostics);
