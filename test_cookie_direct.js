const axios = require('axios');

async function test() {
  const shorturl = "p8_fCfGOC0XVNK75HYroHQ"; 
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const targetUrl = `https://www.teraboxapp.com/s/${shorturl}`;
  
  console.log("Fetching sharing page from teraboxapp.com:", targetUrl);
  try {
    const res = await axios.get(targetUrl, {
      headers: {
        "Cookie": `ndus=${ndus};`,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });
    console.log("Status:", res.status);
    console.log("HTML length:", res.data.length);
    console.log("Includes sign:", res.data.includes("sign"));
    console.log("Includes uk:", res.data.includes("uk"));
  } catch (err) {
    console.error("Error message:", err.message);
    if (err.response) {
      console.log("Response status:", err.response.status);
    }
  }
  process.exit(0);
}

test();
