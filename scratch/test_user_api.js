const axios = require('axios');

async function testEndpoint(endpoint, cookieVal) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Cookie": `ndus=${cookieVal}; lang=en;`,
    "Accept": "application/json",
    "Referer": "https://www.1024tera.com/"
  };

  const url = `https://www.1024tera.com${endpoint}`;
  try {
    const res = await axios.get(url, { headers, timeout: 5000 });
    console.log(`Endpoint: ${endpoint} | Status: ${res.status}`);
    console.log(`Data:`, JSON.stringify(res.data).substring(0, 300));
    return res.data;
  } catch (err) {
    console.log(`Endpoint: ${endpoint} | Error: ${err.message}`);
    return null;
  }
}

async function run() {
  const activeNdus = "YbGxILNpeHui9fLBK9ygAdVBnOHMYolpy4W66HdF"; // active
  const expiredNdus = "YTAfmBNpeHuiDu7rts3dr-9QcWgXmETX0rcscJL5"; // expired

  console.log('=== TESTING ACTIVE COOKIE ===');
  await testEndpoint('/api/user/info', activeNdus);
  await testEndpoint('/api/home/info', activeNdus);
  await testEndpoint('/api/login/info', activeNdus);
  
  console.log('\n=== TESTING EXPIRED COOKIE ===');
  await testEndpoint('/api/user/info', expiredNdus);
  await testEndpoint('/api/home/info', expiredNdus);
  await testEndpoint('/api/login/info', expiredNdus);
}

run();
