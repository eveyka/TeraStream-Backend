const axios = require('axios');

async function testDirectTarget() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  
  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;
  const cookieStr = `ndus=${cookieVal}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  console.log("1. Fetching share page HTML...");
  let sign = "", timestamp = "", uk = "";
  let pcftoken = "";
  let jsToken = "";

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

    // Extract sign, time, uk from meta/og:image
    const ogMatch = html.match(/property="og:image" content="([^"]+)"/) || html.match(/content="([^"]+)" property="og:image"/);
    if (ogMatch) {
      const u = new URL(ogMatch[1].replace(/&amp;/g, "&"));
      sign = u.searchParams.get("sign") || "";
      timestamp = u.searchParams.get("time") || "";
      uk = u.searchParams.get("vuk") || "";
    }

    // Extract pcftoken
    const pcfMatch = html.match(/"pcftoken"\s*:\s*"([a-f0-9]+)"/);
    if (pcfMatch) pcftoken = pcfMatch[1];

    // Extract jsToken from the encoded snippet
    const jsMatch = html.match(/fn%28%22([A-F0-9]+)%22%29/);
    if (jsMatch) jsToken = jsMatch[1];

    console.log(`   Scraped pcftoken: ${pcftoken}`);
    console.log(`   Scraped jsToken: ${jsToken}`);

  } catch (err) {
    console.error("❌ Failed to fetch HTML:", err.message);
    return;
  }

  console.log("\n2. Fetching share list...");
  const listUrl = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20`;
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
    const fileList = listData.list || [];
    fid = fileList[0].fs_id || fileList[0].fid;
    shareid = listData.shareid || listData.share_id;
    console.log(`   Fid: ${fid}, Shareid: ${shareid}`);
  } catch (err) {
    console.error("❌ Failed to fetch list:", err.message);
    return;
  }

  console.log("\n3. Requesting share/download directly from www.1024tera.com...");
  const dlUrl = `https://www.1024tera.com/share/download?clientfrom=h5&psign=0&pcftoken=${pcftoken}&clienttype=0&channel=dubox&scene=purchased_list&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&app_id=250528&web=1&jsToken=${jsToken}&fid_list=[${fid}]&primaryid=${fid}`;
  
  try {
    const res = await axios.get(dlUrl, {
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Referer": `https://www.1024tera.com/sharing/link?surl=${shorturl}`,
        "Accept": "application/json"
      }
    });

    console.log(`Response Status: ${res.status}`);
    console.log(`Response Headers:`, JSON.stringify(res.headers, null, 2));
    console.log(`Response Data:`, JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("❌ Request failed:", err.message);
  }
}

testDirectTarget().then(() => process.exit(0));
