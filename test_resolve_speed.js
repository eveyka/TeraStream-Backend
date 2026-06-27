require('dotenv').config();
const { parseTeraBoxLink } = require('./src/utils/terabox');

async function run() {
  const url = "https://terabox.com/s/19qoxWdM4yNhAt8qdVMdSVA";
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2"; // or other test ndus

  console.log(`Resolving URL: ${url}`);
  console.log(`Process env STREAM_PROXY_URL: ${process.env.STREAM_PROXY_URL}`);
  
  const start = Date.now();
  try {
    const res = await parseTeraBoxLink(url, ndus);
    console.log(`Resolution SUCCESS in ${Date.now() - start}ms`);
    console.log(`Resolved dlink preview: ${res.dlink ? res.dlink.substring(0, 50) + "..." : "none"}`);
  } catch (err) {
    console.log(`Resolution FAILED in ${Date.now() - start}ms`);
    console.error(err);
  }
}

run().then(() => process.exit(0));
