const axios = require('axios');

async function inspectList() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  const cookieStr = `ndus=${cookieVal}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  const listUrl = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
  try {
    const listRes = await axios.get(listUrl, {
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Accept": "application/json"
      }
    });
    console.log("Response JSON:", JSON.stringify(listRes.data, null, 2));
  } catch (err) {
    console.error("Error fetching list:", err.message);
  }
}

inspectList().then(() => process.exit(0));
