const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA"; 
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  const uk = "4399282475133";
  const share_id = "57771916722";
  const fid = "1104315220820671";
  const sign = "FDTAER-DCb740ccc5511e5e8fedcff06b081203-OJ1vDsNxStEICDGFBaxfWp5B9fo=";
  const timestamp = "1781348400";
  const quality = "M3U8_AUTO_360";
  
  console.log("Calling /share/streaming directly...");
  const streamingUrl = `https://www.1024tera.com/share/streaming?app_id=250528&shorturl=${shorturl}&uk=${uk}&shareid=${share_id}&fid=${fid}&type=${quality}&timestamp=${timestamp}&sign=${encodeURIComponent(sign)}&channel=0&clienttype=0&web=1`;
  
  try {
    const res = await axios.get(streamingUrl, {
      headers: { 
        "Cookie": cookieStr, 
        "User-Agent": UA, 
        "Referer": `https://www.1024tera.com/sharing/link?surl=${shorturl}`
      }
    });
    console.log("Status:", res.status);
    console.log("Data type:", typeof res.data);
    const dataStr = typeof res.data === 'object' ? JSON.stringify(res.data) : String(res.data);
    console.log("Data preview:", dataStr.substring(0, 500));
  } catch (err) {
    console.error("Error:", err.message);
    if (err.response) {
      console.log("Response status:", err.response.status);
      console.log("Response data:", JSON.stringify(err.response.data));
    }
  }
  process.exit(0);
}

test();
