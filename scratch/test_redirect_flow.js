const axios = require('axios');

async function testRedirectFlow() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;
  const cookieStr = `ndus=${cookieVal}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  console.log("1. Fetching share page HTML...");
  let sign = "", timestamp = "", uk = "";
  try {
    const htmlRes = await axios.get(sharePage, {
      timeout: 10000,
      headers: { "User-Agent": UA, "Cookie": cookieStr }
    });
    const html = htmlRes.data;
    const ogMatch = html.match(/property="og:image" content="([^"]+)"/) || html.match(/content="([^"]+)" property="og:image"/);
    if (ogMatch) {
      const u = new URL(ogMatch[1].replace(/&amp;/g, "&"));
      sign = u.searchParams.get("sign") || "";
      timestamp = u.searchParams.get("time") || "";
      uk = u.searchParams.get("vuk") || "";
    }
  } catch (err) {
    console.error("Failed to fetch HTML:", err.message);
    return;
  }

  console.log("2. Fetching share list...");
  const listUrl = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
  let fid = "";
  let shareid = "";
  try {
    const listRes = await axios.get(listUrl, {
      headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": sharePage }
    });
    fid = listRes.data.list[0].fs_id || listRes.data.list[0].fid;
    shareid = listRes.data.shareid || listRes.data.share_id;
  } catch (err) {
    console.error("Failed to fetch list:", err.message);
    return;
  }

  console.log("3. Initiating download redirect flow...");
  let nextUrl = `https://www.teraboxapp.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
  
  for (let step = 1; step <= 5; step++) {
    console.log(`\n--- Step ${step}: Requesting ${nextUrl} ---`);
    try {
      const res = await axios.get(nextUrl, {
        maxRedirects: 0,
        validateStatus: () => true,
        headers: {
          "User-Agent": UA,
          "Cookie": cookieStr,
          "Referer": sharePage,
          "Accept": "application/json"
        }
      });
      
      console.log(`Status: ${res.status}`);
      console.log(`Headers:`, JSON.stringify(res.headers, null, 2));
      
      if (res.data) {
        console.log(`Body (first 200 chars):`, typeof res.data === 'object' ? JSON.stringify(res.data) : String(res.data).substring(0, 200));
      }

      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        nextUrl = res.headers.location;
      } else {
        console.log("No redirect. Flow ended.");
        break;
      }
    } catch (err) {
      console.error("Request failed:", err.message);
      break;
    }
  }
}

testRedirectFlow().then(() => process.exit(0));
