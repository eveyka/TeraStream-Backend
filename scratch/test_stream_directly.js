const axios = require('axios');

async function test() {
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  const uk = "4399282475133";
  const share_id = "57771916722";
  const fid = "1104315220820671";
  
  const domains = [
    "www.1024tera.com",
    "www.teraboxapp.com",
    "www.terabox.com",
    "www.teraboxlink.com",
    "www.momotera.com",
    "www.mihaterabox.com",
    "www.1024terabox.com",
    "1024terabox.com"
  ];

  for (const domain of domains) {
    const playStreamUrl = `https://${domain}/play/stream?app_id=250528&uk=${uk}&shareid=${share_id}&fid=${fid}`;
    console.log(`\nTesting playStreamUrl on domain ${domain}...`);
    
    try {
      const res = await axios.get(playStreamUrl, {
        headers: { 
          "User-Agent": UA,
          "Cookie": cookieStr,
          "Accept": "application/json",
          "X-Requested-With": "com.dubox.drive"
        },
        maxRedirects: 0,
        decompress: false,
        validateStatus: (s) => true,
        timeout: 5000
      });
      console.log("  Status:", res.status);
      console.log("  Location Header:", res.headers.location || "none");
      if (res.status !== 404) {
        console.log("  SUCCESS! Non-404 status found!");
        console.log("  Headers:", JSON.stringify(res.headers, null, 2));
        console.log("  Data preview:", JSON.stringify(res.data).substring(0, 300));
      }
    } catch (err) {
      console.error(`  Error on ${domain}:`, err.message);
    }
  }
}

test();
