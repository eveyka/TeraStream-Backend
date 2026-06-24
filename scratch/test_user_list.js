const axios = require('axios');

async function testUserList() {
  const cookieVal = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  
  const urls = [
    'https://www.teraboxapp.com/api/list?dir=%2F&order=name&desc=0&showempty=0&web=1&page=1&num=20',
    'https://www.terabox.com/api/list?dir=%2F&order=name&desc=0&showempty=0&web=1&page=1&num=20'
  ];

  for (const url of urls) {
    try {
      const res = await axios.get(url, {
        timeout: 8000,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Cookie": `ndus=${cookieVal};`
        }
      });
      console.log(`URL: ${url}`);
      console.log(`Response errno: ${res.data.errno}`);
      console.log(`Response keys:`, Object.keys(res.data));
    } catch (err) {
      console.log(`URL: ${url} ERROR: ${err.message}`);
    }
  }
}

testUserList().then(() => process.exit(0));
