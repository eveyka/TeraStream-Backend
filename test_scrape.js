const axios = require('axios');

const domains = [
  'www.terabox.com',
  'terabox.com',
  'www.teraboxapp.com',
  'teraboxapp.com',
  'www.nephobox.com',
  'nephobox.com',
  'www.freeterabox.com',
  'freeterabox.com'
];

async function testDomains() {
  // Try with '1' prepended as TeraBox URLs usually have a '1' prefix
  const rawToken = "1p8_fCfGOC0XVNK75HYroHQ";
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  
  for (const domain of domains) {
    const targetUrl = `https://${domain}/s/${rawToken}`;
    console.log(`\n========================================\nTesting domain: ${domain}`);
    try {
      const res = await axios.get(targetUrl, {
        headers: {
          "Cookie": `ndus=${ndus};`,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9"
        },
        timeout: 5000,
        maxRedirects: 5
      });
      console.log(`Status: ${res.status}`);
      console.log(`Final URL: ${res.request.res.responseUrl}`);
      console.log(`HTML Length: ${res.data.length}`);
      console.log(`Includes sign: ${res.data.includes("sign")}`);
      console.log(`Includes uk: ${res.data.includes("uk")}`);
      console.log(`Includes fn(" or fn%28%22: ${res.data.includes('fn("') || res.data.includes('fn%28%22')}`);
    } catch (err) {
      console.log(`Error: ${err.message}`);
      if (err.response) {
        console.log(`Status: ${err.response.status}`);
        console.log(`Headers:`, JSON.stringify(err.response.headers, null, 2));
      }
    }
  }
}

testDomains();
