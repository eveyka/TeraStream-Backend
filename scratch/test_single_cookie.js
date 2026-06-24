const { parseTeraBoxLink } = require('../src/utils/terabox');

async function testSingle() {
  const url = "https://terabox.com/s/19qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn";
  
  console.log(`Testing custom cookie: ${cookieVal}`);
  const start = Date.now();
  try {
    const res = await parseTeraBoxLink(url, cookieVal);
    console.log(`\n✅ SUCCESS in ${Date.now() - start}ms`);
    console.log(`   Title: ${res.title}`);
    console.log(`   Dlink: ${res.dlink ? res.dlink.substring(0, 80) + '...' : 'NONE'}`);
  } catch (err) {
    console.log(`\n❌ FAILED in ${Date.now() - start}ms`);
    console.log(`   Error: ${err.message}`);
  }
}

testSingle().then(() => process.exit(0));
