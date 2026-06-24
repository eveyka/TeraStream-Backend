const admin = require('firebase-admin');
const axios = require('axios');
const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

const UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
const testShortUrl = "9qoxWdM4yNhAt8qdVMdSVA";

async function verifyCookie(ndus) {
  const headers = {
    "User-Agent": UA,
    "Cookie": `ndus=${ndus}; lang=en;`,
    "X-Requested-With": "com.dubox.drive",
    "Accept": "application/json",
    "Referer": "https://www.teraboxapp.com/"
  };
  try {
    // 1. list
    const listRes = await axios.get(`https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${testShortUrl}&root=1&page=1&num=5`, { headers, timeout: 5000 });
    if (listRes.data.errno !== 0) return `List Fail: ${listRes.data.errmsg}`;
    
    const file = listRes.data.list[0];
    const fid = file.fs_id;
    const shareid = listRes.data.share_id;
    const uk = listRes.data.uk;
    
    const thumbUrlStr = file.thumbs?.url1 || "";
    if (!thumbUrlStr) return "List Success, but no thumbnail to extract sign";
    const thumbUrl = new URL(thumbUrlStr);
    const sign = thumbUrl.searchParams.get("sign");
    const timestamp = thumbUrl.searchParams.get("time");
    
    // 2. download (Hop 1)
    const dlUrl = `https://www.teraboxapp.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
    let hopRes = await axios.get(dlUrl, { headers, maxRedirects: 0, validateStatus: () => true, timeout: 5000 });
    
    if (hopRes.status >= 300 && hopRes.status < 400 && hopRes.headers.location) {
      // Hop 2
      hopRes = await axios.get(hopRes.headers.location, { headers, maxRedirects: 0, validateStatus: () => true, timeout: 5000 });
    }
    
    if (hopRes.data && hopRes.data.errno === 0 && hopRes.data.dlink) {
      return "VALID (200 JSON with dlink)";
    }
    
    return `FAIL: errno=${hopRes.data?.errno}, errmsg=${hopRes.data?.errmsg || 'no dlink'}`;
  } catch (err) {
    return `Error: ${err.message}`;
  }
}

async function checkCookies() {
  const snapshot = await db.collection('cookies').get();
  console.log(`Total cookies found in DB: ${snapshot.size}\n`);
  
  for (const doc of snapshot.docs) {
    const data = doc.data();
    if (data.status === 'active') {
      const result = await verifyCookie(data.value);
      console.log(`- ID: ${doc.id} | Name: ${data.name} | Status: ${data.status} | Result: ${result} | Cookie: ${data.value}`);
    } else {
      console.log(`- ID: ${doc.id} | Name: ${data.name} | Status: ${data.status} (Skipped verification)`);
    }
  }
}

checkCookies().then(() => process.exit(0)).catch(console.error);
