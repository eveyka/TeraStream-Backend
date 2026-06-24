const axios = require('axios');

async function run() {
  const expiredNdus = "YTAfmBNpeHuiDu7rts3dr-9QcWgXmETX0rcscJL5"; // expired cookie
  const testShortUrl = "9qoxWdM4yNhAt8qdVMdSVA";
  
  const headers = {
    "User-Agent": "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36",
    "Cookie": `ndus=${expiredNdus}; lang=en;`,
    "X-Requested-With": "com.dubox.drive",
    "Accept": "application/json",
    "Referer": "https://www.1024tera.com/",
    "Accept-Encoding": "identity"
  };

  try {
    const listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${testShortUrl}&root=1&page=1&num=20`;
    console.log('Fetching list with expired cookie...');
    const res = await axios.get(listUrl, { headers, timeout: 8000 });
    console.log('Response data:', res.data);
  } catch (err) {
    console.error('Error:', err.message);
  }
}

run();
