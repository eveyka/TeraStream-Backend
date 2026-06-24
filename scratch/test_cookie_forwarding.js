const axios = require('axios');

function parseSetCookie(setCookieHeaders, cookieJar = {}) {
  if (!setCookieHeaders) return cookieJar;
  const headers = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  for (const header of headers) {
    const parts = header.split(';');
    if (parts.length > 0) {
      const cookiePart = parts[0].trim();
      const eqIdx = cookiePart.indexOf('=');
      if (eqIdx !== -1) {
        const key = cookiePart.substring(0, eqIdx).trim();
        const val = cookiePart.substring(eqIdx + 1).trim();
        if (key && val) {
          cookieJar[key] = val;
        }
      }
    }
  }
  return cookieJar;
}

function getCookieString(cookieJar) {
  return Object.entries(cookieJar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function testCookieForwarding() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  
  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  let cookieJar = {
    ndus: cookieVal,
    lang: "en"
  };

  console.log("1. Fetching share page HTML...");
  let sign = "", timestamp = "", uk = "";
  try {
    const htmlRes = await axios.get(sharePage, {
      timeout: 10000,
      headers: {
        "User-Agent": UA,
        "Cookie": getCookieString(cookieJar),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      }
    });
    
    // Parse cookies from HTML response
    parseSetCookie(htmlRes.headers['set-cookie'], cookieJar);

    const html = htmlRes.data;
    const ogMatch = html.match(/property="og:image" content="([^"]+)"/) || html.match(/content="([^"]+)" property="og:image"/);
    if (ogMatch) {
      const u = new URL(ogMatch[1].replace(/&amp;/g, "&"));
      sign = u.searchParams.get("sign") || "";
      timestamp = u.searchParams.get("time") || "";
      uk = u.searchParams.get("vuk") || "";
    }
  } catch (err) {
    console.error("❌ Failed to fetch HTML:", err.message);
    return;
  }

  console.log("\n2. Fetching share list...");
  const listUrl = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
  let fid = "";
  let shareid = "";
  try {
    const listRes = await axios.get(listUrl, {
      headers: {
        "User-Agent": UA,
        "Cookie": getCookieString(cookieJar),
        "Referer": sharePage,
        "Accept": "application/json"
      }
    });
    
    parseSetCookie(listRes.headers['set-cookie'], cookieJar);
    const listData = listRes.data;
    const fileList = listData.list || [];
    fid = fileList[0].fs_id || fileList[0].fid;
    shareid = listData.shareid || listData.share_id;
  } catch (err) {
    console.error("❌ Failed to fetch list:", err.message);
    return;
  }

  console.log("\n3. Resolving download link (Hop 1)...");
  const dlUrl = `https://www.teraboxapp.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
  try {
    const dlRes = await axios.get(dlUrl, {
      maxRedirects: 0,
      validateStatus: () => true,
      headers: {
        "User-Agent": UA,
        "Cookie": getCookieString(cookieJar),
        "Referer": sharePage,
        "Accept": "application/json"
      }
    });

    console.log(`   Hop 1 status: ${dlRes.status}`);
    console.log(`   Hop 1 set-cookie headers:`, dlRes.headers['set-cookie'] || 'none');
    
    // Parse cookies from Hop 1
    parseSetCookie(dlRes.headers['set-cookie'], cookieJar);

    if (dlRes.status >= 300 && dlRes.status < 400 && dlRes.headers.location) {
      const redirectUrl = dlRes.headers.location;
      console.log(`✅ Redirected to (Hop 2):`, redirectUrl);
      console.log(`Sending Cookie string:`, getCookieString(cookieJar));
      
      const hop2Res = await axios.get(redirectUrl, {
        maxRedirects: 0,
        validateStatus: () => true,
        headers: {
          "User-Agent": UA,
          "Cookie": getCookieString(cookieJar),
          "Referer": sharePage,
          "Accept": "application/json"
        }
      });
      
      console.log(`   Hop 2 status: ${hop2Res.status}`);
      console.log(`   Hop 2 response data:`, JSON.stringify(hop2Res.data, null, 2));
    }
  } catch (err) {
    console.error("❌ Download error:", err.message);
  }
}

testCookieForwarding().then(() => process.exit(0));
