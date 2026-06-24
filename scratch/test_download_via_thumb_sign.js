const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const ndus = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  const headers = {
    "User-Agent": UA,
    "Cookie": cookieStr,
    "Accept": "application/json",
    "Referer": "https://www.teraboxapp.com/"
  };

  try {
    // 1. Get Share List
    const listUrl = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=5`;
    console.log("Step 1: Fetching list from teraboxapp.com...");
    const listRes = await axios.get(listUrl, { headers });
    const listData = listRes.data;
    
    if (listData.errno !== 0) {
      throw new Error(`List failed: ${listData.errmsg || JSON.stringify(listData)}`);
    }
    
    const file = listData.list[0];
    const fid = file.fs_id;
    const shareid = listData.share_id;
    const uk = listData.uk;
    
    console.log(`Extracted metadata -> uk: ${uk}, shareid: ${shareid}, fid: ${fid}`);

    // Extract sign and time from thumbs URL
    const thumbUrlStr = file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "";
    if (!thumbUrlStr) {
      throw new Error("No thumbnail URL found to extract sign/time");
    }
    
    const thumbUrl = new URL(thumbUrlStr);
    const sign = thumbUrl.searchParams.get("sign");
    const timestamp = thumbUrl.searchParams.get("time");
    
    console.log(`Extracted from thumbnail -> sign: ${sign}, time: ${timestamp}`);

    if (!sign || !timestamp) {
      throw new Error("Failed to extract sign or timestamp from thumbnail URL");
    }

    // 2. Request download link
    let currentUrl = `https://www.teraboxapp.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=0`;
    console.log("\nHop 1: Fetching download link from www.teraboxapp.com...");
    
    let hopCount = 1;
    while (currentUrl && hopCount <= 5) {
      console.log(`Hop ${hopCount} URL: ${currentUrl.substring(0, 150)}...`);
      const res = await axios.get(currentUrl, {
        headers,
        maxRedirects: 0,
        validateStatus: (s) => true
      });
      console.log(`Hop ${hopCount} Status: ${res.status}`);
      console.log(`Hop ${hopCount} Location: ${res.headers.location || 'none'}`);
      
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        currentUrl = res.headers.location;
        hopCount++;
      } else {
        console.log(`Final Response Headers:`, JSON.stringify(res.headers, null, 2));
        console.log(`Final Response Data:`, JSON.stringify(res.data, null, 2));
        break;
      }
    }
    
  } catch (err) {
    console.error("Error:", err.message);
  }
}

test();
