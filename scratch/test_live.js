const axios = require('axios');

async function test() {
  const backendUrl = "https://tera-stream-backend.vercel.app";
  const secret = "JupiterBaniaSecure472Key";
  const testUrl = "https://terabox.com/s/19qoxWdM4yNhAt8qdVMdSVA";

  console.log("Checking live root...");
  try {
    const rootRes = await axios.get(backendUrl);
    console.log("Root status:", rootRes.status);
    console.log("Root body:", rootRes.data);
  } catch (err) {
    console.error("Root failed:", err.message);
  }

  console.log("\nChecking live resolve-internal...");
  try {
    const res = await axios.get(`${backendUrl}/api/video/resolve-internal`, {
      params: {
        url: testUrl,
        secret: secret
      }
    });
    console.log("Resolve Status:", res.status);
    console.log("Resolve Data:", res.data);
  } catch (err) {
    console.error("Resolve failed:", err.message);
    if (err.response) {
      console.log("Status:", err.response.status);
      console.log("Data:", err.response.data);
    }
  }
}

test();
