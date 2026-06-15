const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA"; 
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  // Parameters extracted from previous steps
  const ukVal = "4399282475133";
  const shareid = "57771916722";
  const fid = "1104315220820671";
  const sign = "FDTAER-DCb740ccc5511e5e8fedcff06b081203-OJ1vDsNxStEICDGFBaxfWp5B9fo=";
  const tsVal = "1781348400";
  
  const dlUrl = `https://www.1024tera.com/share/download?app_id=250528&uk=${ukVal}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${tsVal}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
  
  console.log("Calling /share/download with URL:", dlUrl);
  try {
    const res = await axios.get(dlUrl, {
      headers: {
        "Cookie": cookieStr,
        "User-Agent": UA,
        "Referer": `https://www.1024tera.com/sharing/link?surl=${shorturl}`,
        "Accept": "application/json"
      },
      maxRedirects: 0,
      validateStatus: (status) => true
    });
    
    console.log("Status:", res.status);
    console.log("Headers:", JSON.stringify(res.headers, null, 2));
    console.log("Data:", JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("Error:", err.message);
  }
  process.exit(0);
}

test();
