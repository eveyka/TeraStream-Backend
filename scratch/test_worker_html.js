const axios = require('axios');

async function run() {
  try {
    const url = 'https://terastream-proxy.housie009.workers.dev/?mode=test_html&surl=9qoxWdM4yNhAt8qdVMdSVA&ndus=YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn';
    const r = await axios.get(url, { responseType: 'text' });
    console.log('Response body:', r.data);
  } catch (e) {
    console.log(e.message);
  }
}

run().then(() => process.exit(0));
