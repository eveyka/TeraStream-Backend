const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA"; 
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  const listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
  
  try {
    const res = await axios.get(listUrl, {
      headers: {
        "Cookie": cookieStr,
        "User-Agent": UA,
        "Referer": `https://www.1024tera.com/sharing/link?surl=${shorturl}`,
        "Accept": "application/json"
      }
    });
    console.log(JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("Error:", err.message);
  }
  process.exit(0);
}

test();
