require('dotenv').config();
const admin = require('firebase-admin');
const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const { parseTeraBoxLink } = require('../src/utils/terabox');
const { fetchAndRewritePlaylist } = require('../src/utils/hls');
const workerPool = require('../src/utils/workerPool');

async function testQualities() {
  const shareUrl = "https://1024terabox.com/s/1hPCvKZgYu5VLgEIDj-LGiw";
  const ndus = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";

  console.log("=== STEP 1: Resolving share link metadata ===");
  let parsedData;
  try {
    parsedData = await parseTeraBoxLink(shareUrl, ndus);
    console.log("✅ Share link resolved successfully.");
    console.log(`   Title: ${parsedData.title}`);
    console.log(`   Size: ${parsedData.size}`);
  } catch (err) {
    console.error("❌ Failed to resolve share link:", err.message);
    return;
  }

  // Bypass workers for playlist fetch
  const oldUrl = process.env.STREAM_PROXY_URL;
  const oldUrl2 = process.env.STREAM_PROXY_URL_2;
  const oldUrl3 = process.env.STREAM_PROXY_URL_3;
  delete process.env.STREAM_PROXY_URL;
  delete process.env.STREAM_PROXY_URL_2;
  delete process.env.STREAM_PROXY_URL_3;
  workerPool.initPool();

  const qualities = ["M3U8_AUTO_360", "M3U8_AUTO_480", "M3U8_AUTO_720", "M3U8_AUTO_1080"];
  
  console.log("\n=== STEP 2: Testing HLS qualities on TeraBox ===");
  for (const quality of qualities) {
    console.log(`\nTesting quality: ${quality}...`);
    try {
      const playlist = await fetchAndRewritePlaylist(parsedData, quality, ndus, "http", "localhost:3000");
      console.log(`✅ Quality ${quality} is AVAILABLE!`);
      const lines = playlist.split('\n');
      const segmentCount = lines.filter(l => l.trim().startsWith('http')).length;
      console.log(`   Number of segments: ${segmentCount}`);
    } catch (err) {
      console.warn(`❌ Quality ${quality} FAILED: ${err.message}`);
    }
  }

  // Restore env
  process.env.STREAM_PROXY_URL = oldUrl;
  process.env.STREAM_PROXY_URL_2 = oldUrl2;
  process.env.STREAM_PROXY_URL_3 = oldUrl3;
  workerPool.initPool();
  process.exit(0);
}

testQualities();
