const axios = require('axios');

async function test() {
  const invalidCookie = "YQCXBX8peHuiIObm6sFrorNk4JnOLer5Qp8_Lneh";
  const validCookie = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  const testShortUrl = "9qoxWdM4yNhAt8qdVMdSVA";
  const url = `https://www.teraboxapp.com/share/list?app_id=250528&shorturl=${testShortUrl}&root=1&page=1&num=20&by=name&order=asc`;
  
  for (const cookie of [invalidCookie, validCookie]) {
    try {
      const res = await axios.get(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Cookie": `ndus=${cookie}; lang=en;`
        }
      });
      console.log(`Cookie: ${cookie.substring(0, 10)}... => errno: ${res.data.errno}, errmsg: ${res.data.errmsg || 'none'}`);
    } catch (err) {
      console.log(`Error: ${err.message}`);
    }
  }
}

test().then(() => process.exit(0));
