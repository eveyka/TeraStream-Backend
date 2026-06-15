const admin = require('firebase-admin');
const axios = require('axios');

const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

// Cookies to test:
const cookies = {
  "Original Cookie": "YbGxILNpeHuixakUdmyV56K66wpxLFfyfvPq5kui",
  "New Cookie 1": "YbGxILNpeHuioRw-EQLYuHrnvPmTakjkV-UuepJE",
  "New Cookie 2 (latest)": "YV1tohKteHui7wMEnUGvNBxGB5ITKhfjgIxclwkO"
};

async function testWithActiveUrl() {
  // 1. Get an active shortUrl from the database
  const videosSnapshot = await db.collection('videos').limit(5).get();
  if (videosSnapshot.empty) {
    console.log("No videos found in Firestore!");
    return;
  }

  let activeShortUrl = "";
  videosSnapshot.forEach(doc => {
    const data = doc.data();
    if (data.shortUrl && !activeShortUrl) {
      activeShortUrl = data.shortUrl;
    }
  });

  if (!activeShortUrl) {
    console.log("Could not find a valid shortUrl in any video document.");
    return;
  }

  console.log(`Using active database shortUrl: ${activeShortUrl}`);

  // Normalize shortUrl for API
  // e.g. "https://terabox.com/s/1abc" -> "abc"
  let shorturlToken = activeShortUrl;
  const match = activeShortUrl.match(/\/s\/1?([^\/]+)/);
  if (match) {
    shorturlToken = match[1];
  }

  console.log(`Normalized shorturl token: ${shorturlToken}`);

  for (const [name, ndus] of Object.entries(cookies)) {
    console.log(`\nTesting: ${name}`);
    const url = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturlToken}&root=1&page=1&num=5`;
    try {
      const res = await axios.get(url, {
        headers: {
          "Cookie": `ndus=${ndus}; lang=en;`,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept": "application/json"
        },
        timeout: 8000
      });

      const data = res.data;
      const errno = data.errno ?? data.code ?? -1;
      
      // If errno is 0, it is valid!
      // If errno is -6, it means the cookie is invalid/expired (session timeout)
      if (errno === 0) {
        console.log(`RESULT: VALID! (errno: 0, shareid: ${data.shareid})`);
      } else {
        console.log(`RESULT: INVALID/EXPIRED! (errno: ${errno}, errmsg: ${data.errmsg || 'unknown error'})`);
      }
    } catch (err) {
      console.log(`RESULT: Request failed: ${err.message}`);
    }
  }
}

testWithActiveUrl().catch(console.error);
