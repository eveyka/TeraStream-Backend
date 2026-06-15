const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA"; 
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  const uk = "4399282475133";
  const share_id = "57771916722";
  const fid = "1104315220820671";
  
  console.log("Calling /play/stream with Accept-Encoding: identity...");
  const playStreamUrl = `https://www.1024tera.com/play/stream?app_id=250528&uk=${uk}&shareid=${share_id}&fid=${fid}`;
  
  try {
    const res = await axios.get(playStreamUrl, {
      headers: { 
        "Cookie": cookieStr, 
        "User-Agent": UA, 
        "Referer": `https://www.1024tera.com/sharing/link?surl=${shorturl}`,
        "Accept-Encoding": "identity",
        "Accept": "*/*"
      },
      maxRedirects: 0,
      validateStatus: (s) => true
    });
    console.log("Status:", res.status);
    console.log("Headers:", JSON.stringify(res.headers, null, 2));
    console.log("Data preview:", JSON.stringify(res.data).substring(0, 500));
  } catch (err) {
    console.error("Error:", err.message);
  }
  process.exit(0);
}

test();
