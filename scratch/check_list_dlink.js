const axios = require('axios');

async function testListDlink() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  
  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;
  const cookieStr = `ndus=${cookieVal}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  console.log("1. Fetching list...");
  const listUrl = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
  try {
    const listRes = await axios.get(listUrl, {
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Referer": sharePage,
        "Accept": "application/json"
      }
    });
    
    console.log("List Response Status:", listRes.status);
    console.log("List Response Data:", JSON.stringify(listRes.data, null, 2));
  } catch (err) {
    console.error("❌ Failed to fetch list:", err.message);
  }
}

testListDlink().then(() => process.exit(0));
