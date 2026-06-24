const axios = require('axios');

async function testDirect() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  
  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;
  const cookieStr = `ndus=${cookieVal}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  console.log("1. Fetching share page HTML from teraboxapp.com...");
  let sign = "", timestamp = "", uk = "";
  try {
    const htmlRes = await axios.get(sharePage, {
      timeout: 10000,
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      }
    });
    
    const html = htmlRes.data;
    console.log("   HTML fetched successfully. Length:", html.length);

    // Extract sign, time, uk
    const ogMatch = html.match(/property="og:image" content="([^"]+)"/) || html.match(/content="([^"]+)" property="og:image"/);
    if (ogMatch) {
      const u = new URL(ogMatch[1].replace(/&amp;/g, "&"));
      sign = u.searchParams.get("sign") || "";
      timestamp = u.searchParams.get("time") || "";
      uk = u.searchParams.get("vuk") || "";
    }
    console.log(`   Sign: ${sign}, Timestamp: ${timestamp}, Uk: ${uk}`);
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
        "Cookie": cookieStr,
        "Referer": sharePage,
        "Accept": "application/json"
      }
    });
    
    const listData = listRes.data;
    console.log("   List response errno:", listData.errno);
    if (listData.errno !== 0) {
      console.log("❌ List failed:", JSON.stringify(listData));
      return;
    }

    const fileList = listData.list || [];
    if (fileList.length === 0) {
      console.log("❌ No files found");
      return;
    }
    
    fid = fileList[0].fs_id || fileList[0].fid;
    shareid = listData.shareid || listData.share_id;
    console.log(`   Fid: ${fid}, Shareid: ${shareid}`);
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
        "Cookie": cookieStr,
        "Referer": sharePage,
        "Accept": "application/json"
      }
    });

    console.log(`   Hop 1 status: ${dlRes.status}`);
    if (dlRes.status >= 300 && dlRes.status < 400 && dlRes.headers.location) {
      const redirectUrl = dlRes.headers.location;
      console.log(`✅ Redirected to (Hop 2):`, redirectUrl);
      
      const hop2Res = await axios.get(redirectUrl, {
        maxRedirects: 0,
        validateStatus: () => true,
        headers: {
          "User-Agent": UA,
          "Cookie": cookieStr,
          "Referer": sharePage,
          "Accept": "application/json"
        }
      });
      
      console.log(`   Hop 2 status: ${hop2Res.status}`);
      console.log(`   Hop 2 headers:`, JSON.stringify(hop2Res.headers, null, 2));
      console.log(`   Hop 2 response data:`, JSON.stringify(hop2Res.data, null, 2));
    } else {
      console.log(`❌ Hop 1 FAILED! Response:`, JSON.stringify(dlRes.data));
    }
  } catch (err) {
    console.error("❌ Download error:", err.message);
  }
}

testDirect().then(() => process.exit(0));
