const axios = require('axios');

async function test() {
  const shorturl = "p8_fCfGOC0XVNK75HYroHQ";
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  
  console.log("=== Testing TeraBox API endpoints (mobile/app style) ===\n");
  
  const headers = {
    "User-Agent": "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36",
    "Cookie": `ndus=${ndus}; lang=en;`,
    "Accept": "application/json",
    "X-Requested-With": "com.dubox.drive"
  };

  // Test 1: Mobile app share/list
  console.log("Test 1: Mobile UA with share/list...");
  const mobile1 = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&web=1&channel=0&page=1&num=20&by=name&order=asc`;
  try {
    const r = await axios.get(mobile1, { headers, timeout: 8000 });
    const errno = r.data.errno ?? r.data.code;
    console.log(`  errno: ${errno}`);
    if (r.data.list?.[0]) {
      const f = r.data.list[0];
      console.log(`  File: ${f.server_filename} | dlink: ${f.dlink ? 'YES!' : 'no'}`);
    }
  } catch(e) { console.log(`  Error: ${e.message}`); }

  // Test 2: share2 endpoint
  console.log("\nTest 2: /api/shorturlinfo...");
  const api2 = `https://www.1024tera.com/api/shorturlinfo?app_id=250528&shorturl=${shorturl}&root=1`;
  try {
    const r = await axios.get(api2, { headers, timeout: 8000 });
    console.log(`  Response: ${JSON.stringify(r.data).substring(0, 200)}`);
  } catch(e) { console.log(`  Error: ${e.message}, status: ${e.response?.status}`); }

  // Test 3: Try filemanager endpoint
  console.log("\nTest 3: /api/filemetas with shareid...");
  // First get shareid
  const listRes = await axios.get(`https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20`, {
    headers: { ...headers, "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    timeout: 8000
  });
  const shareid = listRes.data.shareid;
  const uk = String(listRes.data.uk || "");
  const fid = String(listRes.data.list?.[0]?.fs_id || "");
  console.log(`  shareid: ${shareid}, uk: ${uk}, fid: ${fid}`);
  
  // Test 4: filemanager/filemetas with path/shareid
  const api4 = `https://www.1024tera.com/api/filemetas?app_id=250528&target=0&dlink=1&uk=${uk}&shareid=${shareid}&fids=[${fid}]&primaryid=${fid}&extra={"seinfo":""}`;
  console.log("\nTest 4: /api/filemetas...");
  try {
    const r = await axios.get(api4, { headers, timeout: 8000 });
    console.log(`  Response: ${JSON.stringify(r.data).substring(0, 300)}`);
  } catch(e) { console.log(`  Error: ${e.message}`); }
  
  // Test 5: xp/filemetas  
  console.log("\nTest 5: /xp/filemetas...");
  const api5 = `https://www.1024tera.com/xp/filemetas?app_id=250528&target=0&dlink=1&uk=${uk}&shareid=${shareid}&primaryid=${fid}&fids=[${fid}]`;
  try {
    const r = await axios.get(api5, { headers, timeout: 8000 });
    console.log(`  Response: ${JSON.stringify(r.data).substring(0, 300)}`);
  } catch(e) { console.log(`  Error: ${e.message}`); }

  // Test 6: Open API - streaming url
  console.log("\nTest 6: /play/stream via open API...");
  const api6 = `https://www.1024tera.com/play/stream?app_id=250528&uk=${uk}&shareid=${shareid}&fid=${fid}`;
  try {
    const r = await axios.get(api6, { 
      headers, 
      timeout: 8000,
      maxRedirects: 0,
      validateStatus: (s) => true
    });
    console.log(`  Status: ${r.status}`);
    if (r.status >= 300 && r.status < 400) console.log(`  Redirect: ${r.headers.location}`);
    else console.log(`  Response: ${JSON.stringify(r.data).substring(0, 200)}`);
  } catch(e) { console.log(`  Error: ${e.message}`); }
}

test().catch(console.error);
