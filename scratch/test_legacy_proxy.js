const axios = require('axios');

async function testLegacy() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

  console.log("Requesting legacy proxy...");
  const proxyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${shorturl}&raw=1`;
  try {
    const res = await axios.get(proxyUrl, {
      headers: { 
        "Cookie": `ndus=${cookieVal};`,
        "User-Agent": UA 
      }
    });

    console.log("Legacy Proxy Status:", res.status);
    console.log("Legacy Proxy Data:", JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("❌ Legacy proxy request failed:", err.message);
    if (err.response) {
      console.log("Status:", err.response.status);
      console.log("Data:", JSON.stringify(err.response.data, null, 2));
    }
  }
}

testLegacy().then(() => process.exit(0));
