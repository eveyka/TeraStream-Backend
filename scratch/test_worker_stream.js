const axios = require('axios');

async function test() {
  const workerUrl = "https://terastream-proxy.housie009.workers.dev";
  const token = "8b3a466e775b4c53ab74de6082d95348:542ab497763c7514b7822c0c31193b3cd076600979932f925c35e2a179c303ff8d5103ba67bb592e3a21d9a9c739b121e3e51812ebc9d754954bc105a4a3939d62ae7d9f3f5d49e649d5b50b6b1c97c21180fcdb38d1c3cab0942044bd4292d8c19ff175bae248574c3dae91451520b412f8e2597d7a6cef6d724ca536ac6cb0";

  const targetUrl = `${workerUrl}/?token=${encodeURIComponent(token)}&file_name=test.mp4`;
  console.log("Calling Cloudflare Worker:", targetUrl);

  try {
    const res = await axios.get(targetUrl, {
      headers: {
        "Range": "bytes=0-100",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      },
      timeout: 20000
    });
    console.log("Status:", res.status);
    console.log("Headers:", res.headers);
    console.log("Data preview:", res.data ? res.data.substring(0, 100) : "empty");
  } catch (err) {
    console.error("Worker stream request failed:", err.message);
    if (err.response) {
      console.log("Status:", err.response.status);
      console.log("Data:", err.response.data);
    }
  }
}

test();
