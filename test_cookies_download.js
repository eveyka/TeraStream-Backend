const admin = require('firebase-admin');
const axios = require('axios');

const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

const cookies = {
  "Original Cookie": "YbGxILNpeHuixakUdmyV56K66wpxLFfyfvPq5kui",
  "New Cookie 1": "YbGxILNpeHuioRw-EQLYuHrnvPmTakjkV-UuepJE",
  "New Cookie 2 (latest)": "YV1tohKteHui7wMEnUGvNBxGB5ITKhfjgIxclwkO"
};

async function testDownload() {
  const videosSnapshot = await db.collection('videos').limit(5).get();
  if (videosSnapshot.empty) {
    console.log("No videos found in Firestore!");
    return;
  }

  let activeVideo = null;
  videosSnapshot.forEach(doc => {
    const data = doc.data();
    if (data.shortUrl && data.uk && data.shareid && data.sign && data.timestamp && data.fs_id && !activeVideo) {
      activeVideo = data;
    }
  });

  if (!activeVideo) {
    console.log("Could not find a video document with all required metadata (uk, shareid, sign, timestamp, fs_id).");
    return;
  }

  console.log(`Using active video: ${activeVideo.title}`);
  console.log(`Short URL: ${activeVideo.shortUrl}`);
  console.log(`uk: ${activeVideo.uk}, shareid: ${activeVideo.shareid}`);

  for (const [name, ndus] of Object.entries(cookies)) {
    console.log(`\nTesting: ${name}`);
    const dlUrl = `https://www.1024tera.com/share/download?app_id=250528&uk=${activeVideo.uk}&shareid=${activeVideo.shareid}&sign=${encodeURIComponent(activeVideo.sign)}&timestamp=${activeVideo.timestamp}&fid_list=[${activeVideo.fs_id}]&primaryid=${activeVideo.fs_id}&web=1`;
    
    try {
      const res = await axios.get(dlUrl, {
        headers: {
          "Cookie": `ndus=${ndus}; lang=en;`,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Referer": "https://www.1024tera.com/",
          "Accept": "application/json"
        },
        timeout: 10000,
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 400
      });

      if (res.status >= 300 && res.status < 400) {
        console.log(`RESULT: VALID! Redirected to download location (302).`);
      } else {
        const errno = res.data.errno ?? res.data.code ?? -1;
        if (errno === 0 && res.data.dlink) {
          console.log(`RESULT: VALID! Returned dlink: ${res.data.dlink.substring(0, 40)}...`);
        } else {
          console.log(`RESULT: INVALID! (errno: ${errno}, errmsg: ${res.data.errmsg || 'session expired'})`);
        }
      }
    } catch (err) {
      console.log(`RESULT: Failed with error: ${err.message}`);
    }
  }
}

testDownload().catch(console.error);
