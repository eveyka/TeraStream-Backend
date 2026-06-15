const axios = require('axios');

async function test() {
  const workerUrl = "https://terastream-proxy.housie009.workers.dev";
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA"; 
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  
  const targetUrl = `${workerUrl}/?mode=resolve&surl=${shorturl}&ndus=${ndus}`;
  console.log("Calling your Cloudflare Worker directly:", targetUrl);
  
  try {
    const res = await axios.get(targetUrl, {
      timeout: 15000,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      }
    });
    console.log("Status:", res.status);
    console.log("Response data:", JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("Error:", err.message);
    if (err.response) {
      console.log("Response status:", err.response.status);
      console.log("Response data:", JSON.stringify(err.response.data));
    }
  }
  process.exit(0);
}

test();
