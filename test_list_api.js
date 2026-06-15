const axios = require('axios');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA"; 
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  const listUrl = `https://www.1024tera.com/share/list?app_id=250528&shorturl=${shorturl}&root=1&page=1&num=20&by=name&order=asc`;
  
  console.log("Fetching share list from 1024tera.com:", listUrl);
  try {
    const res = await axios.get(listUrl, {
      headers: {
        "Cookie": cookieStr,
        "User-Agent": UA,
        "Referer": `https://www.1024tera.com/sharing/link?surl=${shorturl}`,
        "Accept": "application/json"
      }
    });
    console.log("Status:", res.status);
    console.log("Data errno:", res.data.errno);
    console.log("Data list count:", res.data.list?.length);
    if (res.data.list && res.data.list.length > 0) {
      const file = res.data.list[0];
      console.log("File Name:", file.server_filename);
      console.log("File Size:", file.size);
      console.log("File dlink present?", !!file.dlink);
      console.log("fs_id:", file.fs_id);
    }
    console.log("shareid:", res.data.shareid);
    console.log("uk:", res.data.uk);
    console.log("server_time:", res.data.server_time);
  } catch (err) {
    console.error("Error message:", err.message);
  }
  process.exit(0);
}

test();
