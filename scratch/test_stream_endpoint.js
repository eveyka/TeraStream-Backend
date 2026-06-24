const axios = require('axios');

async function testStream() {
  // Use the token from the user's log:
  const token = "268f474e984ed6c13a1f8606477a3fc7:23a7c3a59d191cbc2eb876b0e9455c9bfc9edc8c0b0197c6582800bc000dc1be5fc0ac6deb9626372345019c2214d51985b386a07151669e816f4871df2c3975cf5956f41c0014c35e799afd4b2e3420e7a21f8c5ead6a1bc7abe18c7df43372007502a1006f6ebf6d4741ddf1a2050c34831277f28da45fbe4543f27fa5f709472c0725df75dca26cd5a21809ca567d1e62cdfafcb5bc37d1048046909a7b56";
  const url = `https://terastream-proxy.housie009.workers.dev?token=${encodeURIComponent(token)}`;

  console.log(`Sending initial load request (Range: bytes=0-100) to CF Worker...`);
  try {
    const res = await axios.get(url, {
      headers: {
        "Range": "bytes=0-100",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
      },
      responseType: 'text',
      validateStatus: () => true
    });

    console.log(`Status: ${res.status}`);
    console.log(`Headers:`, JSON.stringify(res.headers, null, 2));
    console.log(`Body (first 500 chars):`, res.data.substring(0, 500));
  } catch (err) {
    console.error("❌ Request failed:", err.message);
  }
}

testStream().then(() => process.exit(0));
