const axios = require('axios');

async function testDirect1024() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  
  const sharePage = `https://www.1024tera.com/sharing/link?surl=${shorturl}`;
  const cookieStr = `ndus=${cookieVal}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  console.log("1. Fetching share page HTML from 1024tera.com...");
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
}

testDirect1024().then(() => process.exit(0));
