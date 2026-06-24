const axios = require('axios');

async function testParseTeraboxApp() {
  const shorturl = "ayd1t_pKVpvUabA1JPnBEQ";
  const ndus = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  
  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;
  const cookieStr = `ndus=${ndus}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  console.log(`Starting parse simulation for shorturl: ${shorturl}...`);
  
  try {
    // 1. Fetch metadata
    console.log("Fetching metadata...");
    const htmlRes = await axios.get(sharePage, {
      timeout: 15000,
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      }
    });
    
    const html = htmlRes.data;
    let sign = "", timestamp = "", uk = "";
    const ogMatch = html.match(/property="og:image" content="([^"]+)"/) || html.match(/content="([^"]+)" property="og:image"/);
    if (ogMatch) {
      const u = new URL(ogMatch[1].replace(/&amp;/g, "&"));
      sign = u.searchParams.get("sign") || "";
      timestamp = u.searchParams.get("time") || "";
      uk = u.searchParams.get("vuk") || "";
    }
    console.log(`   Sign extracted: ${sign ? 'YES' : 'NO'}, UK: ${uk}`);

    // 2. Fetch list
    const listUrl = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
    const listRes = await axios.get(listUrl, {
      timeout: 15000,
      headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": sharePage, "Accept": "application/json" }
    });
    
    const listData = listRes.data;
    if (listData.errno !== 0) {
      throw new Error(`List failed: ${listData.errmsg} (code ${listData.errno})`);
    }

    const file = listData.list[0];
    if (!file) throw new Error("No files in share list");
    const fid = file.fs_id || file.fid;
    const shareid = listData.shareid || listData.share_id;
    console.log(`   File title: ${file.server_filename}`);

    // 3. Resolve download link
    const dlUrl = `https://www.teraboxapp.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
    const dlRes = await axios.get(dlUrl, {
      timeout: 15000,
      maxRedirects: 0,
      validateStatus: () => true,
      headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": sharePage, "Accept": "application/json" }
    });

    if (dlRes.status >= 300 && dlRes.status < 400 && dlRes.headers.location) {
      console.log("✅ SUCCESS! Resolved Dlink:", dlRes.headers.location);
    } else if (dlRes.data && dlRes.data.errno === 0) {
      console.log("✅ SUCCESS! Resolved Dlink JSON:", dlRes.data.dlink);
    } else {
      console.log("❌ FAILED! Response:", JSON.stringify(dlRes.data));
    }

  } catch (err) {
    console.error("❌ Error during simulation:", err.message);
  }
}

testParseTeraboxApp().then(() => process.exit(0));
