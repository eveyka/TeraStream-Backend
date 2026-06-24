const axios = require('axios');

async function run() {
  const ndus = "YbGxILNpeHui9fLBK9ygAdVBnOHMYolpy4W66HdF"; // active cookie from DB
  const testShortUrl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  const UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
  const headers = {
    "User-Agent": UA,
    "Cookie": cookieStr,
    "X-Requested-With": "com.dubox.drive",
    "Accept": "application/json",
    "Referer": "https://www.1024tera.com/",
    "Accept-Encoding": "identity"
  };

  try {
    // 1. Fetch list
    const listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${testShortUrl}&root=1&page=1&num=20`;
    console.log('[Step 1] Fetching list...');
    const listRes = await axios.get(listUrl, { headers, timeout: 8000 });
    const listData = listRes.data;
    
    if (listData.errno !== 0) {
      console.error(`List failed: errno = ${listData.errno}, msg = ${listData.errmsg}`);
      return;
    }
    
    const file = listData.list && listData.list[0];
    if (!file) {
      console.error('No files found');
      return;
    }
    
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

    console.log(`Extracted: fid=${fid}, shareid=${shareid}, uk=${uk}, sign=${sign}, timestamp=${timestamp}`);

    // 2. Try old /play/stream API
    console.log('\n[Step 2] Testing /play/stream...');
    const playUrl = `https://www.1024tera.com/play/stream?app_id=250528&uk=${uk}&shareid=${shareid}&fid=${fid}`;
    const playRes = await axios.get(playUrl, { headers, timeout: 8000, maxRedirects: 0, validateStatus: () => true });
    console.log(`/play/stream response status:`, playRes.status);
    console.log(`/play/stream response data:`, playRes.data);

    // 3. Try new /share/download API
    console.log('\n[Step 3] Testing /share/download...');
    const dlUrl = `https://www.1024tera.com/share/download?app_id=250528&uk=${uk}&shareid=${shareid}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&fid_list=[${fid}]&primaryid=${fid}&web=1`;
    const dlRes = await axios.get(dlUrl, { headers, timeout: 8000, maxRedirects: 0, validateStatus: () => true });
    console.log(`/share/download response status:`, dlRes.status);
    console.log(`/share/download response location:`, dlRes.headers.location);
    console.log(`/share/download response data:`, dlRes.data);

  } catch (err) {
    console.error('Error:', err.message);
  }
}

run();
