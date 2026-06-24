const axios = require('axios');
const { db } = require('../src/config/firebase');

async function testQuota(cookieVal, domain) {
  const url = `https://${domain}/api/quota?app_id=250528&web=1`;
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Cookie": `ndus=${cookieVal};`,
    "Referer": `https://${domain}/`
  };

  try {
    const res = await axios.get(url, { headers, timeout: 5000 });
    return res.data;
  } catch (err) {
    return { error: err.message };
  }
}

async function testGetInfo(cookieVal, domain) {
  const url = `https://${domain}/api/user/getinfo?app_id=250528`;
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Cookie": `ndus=${cookieVal};`,
    "Referer": `https://${domain}/`
  };

  try {
    const res = await axios.get(url, { headers, timeout: 5000 });
    return res.data;
  } catch (err) {
    return { error: err.message };
  }
}

async function run() {
  const snapshot = await db.collection('cookies').get();
  const cookies = [];
  snapshot.forEach(doc => {
    const data = doc.data();
    if (data.status === 'active') {
      cookies.push({ id: doc.id, name: data.name, value: data.value });
    }
  });

  const domains = ['www.1024tera.com', 'www.teraboxapp.com', 'www.terabox.com'];

  console.log(`Testing ${cookies.length} active cookies across ${domains.length} domains...`);

  for (const cookie of cookies) {
    console.log(`\n==========================================`);
    console.log(`Cookie: "${cookie.name}" (ID: ${cookie.id})`);
    console.log(`==========================================`);

    for (const domain of domains) {
      const quotaRes = await testQuota(cookie.value, domain);
      const getInfoRes = await testGetInfo(cookie.value, domain);
      
      console.log(`[${domain}] Quota:`, JSON.stringify(quotaRes));
      console.log(`[${domain}] GetInfo:`, JSON.stringify(getInfoRes));
    }
  }
  process.exit(0);
}

run();
