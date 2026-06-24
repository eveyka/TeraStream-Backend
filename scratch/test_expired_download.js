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
    const listRes = await axios.get(listUrl, { headers, timeout: 8000 });
    const listData = listRes.data;
    
    const file = listData.list && listData.list[0];
    const fid = file.fs_id || file.fid;
    const shareid = listData.shareid || listData.share_id;
    const uk = listData.uk;
    
    // Extract sign/timestamp
    let sign = "";
    let timestamp = String(listData.server_time || "");
    const thumbUrlStr = file.thumbs?.url3 || file.thumbs?.url2 || file.thumbs?.url1 || "";
    if (thumbUrlStr) {
      try {
        const u = new URL(thumbUrlStr);
        sign = u.searchParams.get("sign") || "";
        timestamp = u.searchParams.get("time") || timestamp;
      } catch (_) {}
    }

    const dlUrl = `https://www.1024tera.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
    console.log('Fetching download link with expired cookie...');
    const dlRes = await axios.get(dlUrl, { headers, timeout: 8000, maxRedirects: 0, validateStatus: () => true });
    console.log('Response status:', dlRes.status);
    console.log('Response data:', dlRes.data);
  } catch (err) {
    console.error('Error:', err.message);
  }
}

run();
