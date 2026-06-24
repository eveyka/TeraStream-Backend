const axios = require('axios');

const testShortUrl = "9qoxWdM4yNhAt8qdVMdSVA";
const ndus = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";

const MOBILE_UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

async function runTest(configName, ua, useXRequestedWith, webParam, useRefererDomain) {
  console.log(`\n==================================================`);
  console.log(`TEST CONFIG: ${configName}`);
  console.log(`UA: ${ua.substring(0, 50)}...`);
  console.log(`X-Requested-With: ${useXRequestedWith ? 'com.dubox.drive' : 'none'}`);
  console.log(`web parameter: ${webParam}`);
  console.log(`Referer/Request Domain: ${useRefererDomain}`);
  console.log(`==================================================`);

  const headers = {
    "User-Agent": ua,
    "Cookie": `ndus=${ndus}; lang=en;`,
    "Accept": "application/json",
    "Referer": `https://${useRefererDomain}/`
  };

  if (useXRequestedWith) {
    headers["X-Requested-With"] = "com.dubox.drive";
  }

  try {
    // Step 1: list API
    const listUrl = `https://${useRefererDomain}/share/list?app_id=250528&shorturl=${testShortUrl}&root=1&page=1&num=5`;
    console.log(`[Step 1] Fetching list from ${listUrl}...`);
    const listRes = await axios.get(listUrl, { headers, timeout: 5000 });
    
    if (listRes.data.errno !== 0) {
      console.log(`[FAIL] List errno: ${listRes.data.errno}, errmsg: ${listRes.data.errmsg}`);
      return;
    }
    
    const file = listRes.data.list[0];
    const fid = file.fs_id;
    const shareid = listRes.data.share_id;
    const uk = listRes.data.uk;
    
    console.log(`[SUCCESS] Extracted metadata -> uk: ${uk}, shareid: ${shareid}, fid: ${fid}`);

    const thumbUrlStr = file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "";
    if (!thumbUrlStr) {
      console.log(`[FAIL] No thumbnail url to extract sign/time`);
      return;
    }
    
    const thumbUrl = new URL(thumbUrlStr);
    const sign = thumbUrl.searchParams.get("sign");
    const timestamp = thumbUrl.searchParams.get("time");
    console.log(`[SUCCESS] Extracted from thumb -> sign: ${sign}, time: ${timestamp}`);

    if (!sign || !timestamp) {
      console.log(`[FAIL] Failed to extract sign or timestamp`);
      return;
    }

    // Step 2: download API (Hop 1)
    const dlUrl = `https://${useRefererDomain}/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=${webParam}`;
    console.log(`[Step 2] Fetching download link from ${dlUrl}...`);
    
    let hopRes = await axios.get(dlUrl, { headers, maxRedirects: 0, validateStatus: () => true, timeout: 5000 });
    console.log(`[Hop 1 Status]: ${hopRes.status}`);
    
    if (hopRes.status >= 300 && hopRes.status < 400 && hopRes.headers.location) {
      const nextUrl = hopRes.headers.location;
      console.log(`[Hop 1 Redirects to]: ${nextUrl.substring(0, 150)}...`);
      hopRes = await axios.get(nextUrl, { headers, maxRedirects: 0, validateStatus: () => true, timeout: 5000 });
      console.log(`[Hop 2 Status]: ${hopRes.status}`);
    }

    console.log(`[Final Response Headers]:`, JSON.stringify(hopRes.headers, null, 2));
    console.log(`[Final Response Data]:`, JSON.stringify(hopRes.data, null, 2));
  } catch (err) {
    console.error(`[ERROR]: ${err.message}`);
  }
}

async function start() {
  // Test 1: Mobile Headers with web=1 (Referer: teraboxapp.com)
  await runTest("Mobile App Simulation (web=1, teraboxapp.com)", MOBILE_UA, true, 1, "www.teraboxapp.com");

  // Test 2: Mobile Headers with web=0 (Referer: teraboxapp.com)
  await runTest("Mobile App Simulation (web=0, teraboxapp.com)", MOBILE_UA, true, 0, "www.teraboxapp.com");

  // Test 3: Desktop Browser with web=1 (Referer: teraboxapp.com)
  await runTest("Desktop Browser (web=1, teraboxapp.com)", DESKTOP_UA, false, 1, "www.teraboxapp.com");

  // Test 4: Desktop Browser with web=1 (Referer: 1024tera.com)
  await runTest("Desktop Browser (web=1, 1024tera.com)", DESKTOP_UA, false, 1, "www.1024tera.com");

  // Test 5: Mobile App with web=1 (Referer: momotera.com)
  await runTest("Mobile App Simulation (web=1, momotera.com)", MOBILE_UA, true, 1, "www.momotera.com");
}

start().then(() => process.exit(0));
