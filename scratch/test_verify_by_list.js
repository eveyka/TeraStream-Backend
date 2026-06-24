const axios = require('axios');

async function testGetInfo(cookieVal) {
  const url = 'https://www.teraboxapp.com/api/user/getinfo?app_id=250528';
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Cookie": `ndus=${cookieVal};`
  };

  try {
    const res = await axios.get(url, { headers, timeout: 5000 });
    console.log(`Cookie: ${cookieVal.substring(0, 10)}...`);
    console.log(`  Status: ${res.status}`);
    console.log(`  Data:`, JSON.stringify(res.data));
  } catch (err) {
    console.log(`Cookie: ${cookieVal.substring(0, 10)}... ERROR: ${err.message}`);
  }
}

async function run() {
  const activeNdus = "YbGxILNpeHui9fLBK9ygAdVBnOHMYolpy4W66HdF"; // active
  const expiredNdus = "YTAfmBNpeHuiDu7rts3dr-9QcWgXmETX0rcscJL5"; // expired

  console.log('--- TESTING ACTIVE COOKIE ---');
  await testGetInfo(activeNdus);

  console.log('\n--- TESTING EXPIRED COOKIE ---');
  await testGetInfo(expiredNdus);
}

run();
