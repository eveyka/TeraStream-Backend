const axios = require('axios');

async function testMainPage(cookieVal) {
  const url = 'https://www.1024tera.com/main';
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Cookie": `ndus=${cookieVal};`
  };

  try {
    const res = await axios.get(url, {
      headers,
      timeout: 10000,
      maxRedirects: 5,
      validateStatus: () => true
    });
    console.log(`Cookie: ${cookieVal.substring(0, 10)}...`);
    console.log(`  Status: ${res.status}`);
    console.log(`  Final URL: ${res.request.res.responseUrl || url}`);
    const html = res.data || '';
    if (html.includes('login') && !html.includes('username') && !html.includes('user_name')) {
      console.log('  Result: Redirected to login or login page detected (Cookie is INVALID/EXPIRED).');
    } else {
      console.log('  Result: Logged in dashboard detected (Cookie is VALID!).');
    }
  } catch (err) {
    console.log(`Cookie: ${cookieVal.substring(0, 10)}... ERROR: ${err.message}`);
  }
}

async function run() {
  const activeNdus = "YbGxILNpeHui9fLBK9ygAdVBnOHMYolpy4W66HdF"; // active
  const expiredNdus = "YTAfmBNpeHuiDu7rts3dr-9QcWgXmETX0rcscJL5"; // expired

  console.log('--- TESTING ACTIVE COOKIE ---');
  await testMainPage(activeNdus);

  console.log('\n--- TESTING EXPIRED COOKIE ---');
  await testMainPage(expiredNdus);
}

run();
