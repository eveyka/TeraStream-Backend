const axios = require('axios');

async function testViaWorker() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  const workerUrl = `https://terastream-proxy.housie009.workers.dev/?mode=resolve&surl=${shorturl}&ndus=${encodeURIComponent(cookieVal)}`;
  
  console.log(`Sending resolve request to CF Worker...`);
  console.log(`URL: ${workerUrl}\n`);
  
  try {
    const res = await axios.get(workerUrl, { timeout: 15000 });
    console.log(`CF Worker Response:`);
    console.log(JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.log(`❌ Request failed: ${err.message}`);
    if (err.response) {
      console.log(`Status: ${err.response.status}`);
      console.log(`Data:`, JSON.stringify(err.response.data));
    }
  }
}

testViaWorker().then(() => process.exit(0));
