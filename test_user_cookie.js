const axios = require('axios');

async function test() {
  const shorturl = "abcdefghijklmnop"; // Non-cached to force upstream call
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const proxyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${shorturl}&raw=1`;
  
  console.log("Testing validation for cookie:", ndus);
  try {
    const res = await axios.get(proxyUrl, {
      headers: {
        "Cookie": `ndus=${ndus};`,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      }
    });
    console.log("Status:", res.status);
    console.log("Data:", JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("Error message:", err.message);
    if (err.response) {
      console.log("Response data:", JSON.stringify(err.response.data, null, 2));
    }
  }
  process.exit(0);
}

test();
