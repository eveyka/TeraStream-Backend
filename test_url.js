const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;

  // Test multiple domain + param combos for share/list
  const domains = [
    'https://www.1024tera.com',
    'https://www.terabox.app',
    'https://www.teraboxapp.com',
    'https://1024tera.com'
  ];

  console.log("=== Testing /share/list on all domains WITHOUT jsToken ===\n");
  for (const d of domains) {
    const url = `${d}/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20`;
    try {
      const r = await axios.get(url, {
        timeout: 6000,
        headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": d+"/", "Accept": "application/json" }
      });
      const errno = r.data.errno ?? r.data.code ?? -1;
      const f = r.data.list?.[0];
      console.log(`${d}: errno=${errno} | file=${f?.server_filename || 'N/A'} | dlink=${f?.dlink ? 'YES!' : 'no'}`);
    } catch(e) {
      console.log(`${d}: ERROR - ${e.message} (${e.response?.status || 'N/A'})`);
    }
  }

  console.log("\n=== Testing /share/list with web=1 but no jsToken ===\n");
  for (const d of domains) {
    const url = `${d}/share/list?app_id=250528&shorturl=${shorturl}&root=1&web=1&channel=0&page=1&num=20`;
    try {
      const r = await axios.get(url, {
        timeout: 6000,
        headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": d+"/", "Accept": "application/json" }
      });
      const errno = r.data.errno ?? r.data.code ?? -1;
      const f = r.data.list?.[0];
      console.log(`${d} (web=1): errno=${errno} | file=${f?.server_filename || 'N/A'}`);
    } catch(e) {
      console.log(`${d} (web=1): ERROR - ${e.message}`);
    }
  }

  // Try with original full token (with leading 1)
  console.log("\n=== Testing with FULL token (19qoxWdM4yNhAt8qdVMdSVA) ===");
  const fullToken = "19qoxWdM4yNhAt8qdVMdSVA";
  try {
    const r = await axios.get(`https://www.1024tera.com/share/list?app_id=250528&shorturl=${fullToken}&root=1&page=1&num=20`, {
      timeout: 6000,
      headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": "https://www.1024tera.com/", "Accept": "application/json" }
    });
    const errno = r.data.errno ?? r.data.code ?? -1;
    console.log(`Full token errno: ${errno} | errmsg: ${r.data.errmsg || 'none'}`);
    if (r.data.list?.[0]) console.log(`File: ${r.data.list[0].server_filename}`);
  } catch(e) {
    console.log(`Full token Error: ${e.message}`);
  }

  // Try with different Referer matching the share page
  console.log("\n=== Testing with Referer=sharing page ===");
  const referer = `https://www.1024tera.com/sharing/link?surl=${shorturl}&clearCache=1`;
  try {
    const r = await axios.get(`https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20`, {
      timeout: 6000,
      headers: { "User-Agent": UA, "Cookie": cookieStr, "Referer": referer, "Accept": "application/json" }
    });
    const errno = r.data.errno ?? r.data.code ?? -1;
    console.log(`With sharepage Referer: errno=${errno} | errmsg: ${r.data.errmsg || 'none'}`);
    if (r.data.list?.[0]) console.log(`File: ${r.data.list[0].server_filename}`);
  } catch(e) {
    console.log(`Referer Error: ${e.message}`);
  }
}

test().catch(console.error);
