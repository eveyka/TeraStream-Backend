const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
  
  const headers = {
    "User-Agent": UA,
    "Cookie": `ndus=${ndus}; lang=en;`,
    "X-Requested-With": "com.dubox.drive",
    "Accept": "application/json"
  };

  const listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=5`;
  try {
    const res = await axios.get(listUrl, { headers });
    console.log("FULL LIST API RESPONSE KEYS:", Object.keys(res.data));
    console.log("FULL LIST API DATA:", JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("Error:", err.message);
  }
}

test();
