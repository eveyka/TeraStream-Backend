const axios = require('axios');

async function testGetInfo() {
  const cookieVal = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  
  const urls = [
    'https://www.teraboxapp.com/api/user/getinfo?app_id=250528',
    'https://www.teraboxapp.com/api/user/getinfo'
  ];

  for (const url of urls) {
    try {
      console.log(`Sending request to ${url}...`);
      const res = await axios.get(url, {
        timeout: 15000,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Cookie": `ndus=${cookieVal};`
        }
      });
      console.log(`Response:`, JSON.stringify(res.data));
    } catch (err) {
      console.log(`ERROR: ${err.message}`);
    }
  }
}

testGetInfo().then(() => process.exit(0));
