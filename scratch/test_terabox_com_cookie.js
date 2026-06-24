const axios = require('axios');

const testShortUrl = "9qoxWdM4yNhAt8qdVMdSVA";
const ndus = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";

const domains = [
  "www.terabox.com",
  "terabox.com",
  "www.1024tera.com",
  "www.teraboxapp.com",
  "www.teraboxlink.com"
];

async function testDomain(domain) {
  console.log(`\nTesting Domain: ${domain}`);
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Cookie": `ndus=${ndus}; lang=en;`,
    "Referer": `https://${domain}/`,
    "Accept": "application/json"
  };

  try {
    // 1. List
    const listUrl = `https://${domain}/share/list?app_id=250528&shorturl=${testShortUrl}&root=1&page=1&num=5`;
    const listRes = await axios.get(listUrl, { headers, timeout: 5000 });
    if (listRes.data.errno !== 0) {
      console.log(`- List failed: errno=${listRes.data.errno}`);
      return;
    }

    const file = listRes.data.list[0];
    const fid = file.fs_id;
    const shareid = listRes.data.share_id;
    const uk = listRes.data.uk;

    const thumbUrlStr = file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "";
    if (!thumbUrlStr) {
      console.log("- No thumbnail found for sign");
      return;
    }
    const thumbUrl = new URL(thumbUrlStr);
    const sign = thumbUrl.searchParams.get("sign");
    const timestamp = thumbUrl.searchParams.get("time");

    // 2. Download (with web=1)
    const dlUrl = `https://${domain}/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
    let res = await axios.get(dlUrl, { headers, maxRedirects: 0, validateStatus: () => true, timeout: 5000 });
    
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const redirectedUrl = res.headers.location;
      res = await axios.get(redirectedUrl, { headers, maxRedirects: 0, validateStatus: () => true, timeout: 5000 });
    }

    console.log(`- Download Status (final): ${res.status}`);
    console.log(`- Download Data (final):`, JSON.stringify(res.data));

  } catch (err) {
    console.log(`- Error: ${err.message}`);
  }
}

async function start() {
  for (const d of domains) {
    await testDomain(d);
  }
}

start().then(() => process.exit(0));
