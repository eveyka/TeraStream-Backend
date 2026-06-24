const axios = require('axios');

async function test() {
  const ndus = "YQCXBX8peHuinXNlt1BubTQnYygZt1t88fXDKrw2";
  const UA = "TeraBox/3.29.1.1 (Linux; Android 13; Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  
  const uk = "4399282475133";
  const share_id = "57771916722";
  const fid = "1104315220820671";
  
  // Hop 1: Call www.teraboxapp.com
  let currentUrl = `https://www.teraboxapp.com/play/stream?app_id=250528&uk=${uk}&shareid=${share_id}&fid=${fid}`;
  console.log("Hop 1: Requesting", currentUrl);
  
  try {
    let res = await axios.get(currentUrl, {
      headers: { 
        "Cookie": cookieStr, 
        "User-Agent": UA, 
        "X-Requested-With": "com.dubox.drive",
        "Referer": "https://www.teraboxapp.com/",
        "Accept-Encoding": "identity",
        "Accept": "*/*"
      },
      maxRedirects: 0,
      validateStatus: (s) => true
    });
    
    console.log("Hop 1 Status:", res.status);
    console.log("Hop 1 Location:", res.headers.location);

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      // Hop 2: Request the redirected URL
      currentUrl = res.headers.location;
      console.log("\nHop 2: Requesting redirect URL:", currentUrl);
      
      const hop2Res = await axios.get(currentUrl, {
        headers: {
          "Cookie": cookieStr,
          "User-Agent": UA,
          "X-Requested-With": "com.dubox.drive",
          "Referer": "https://www.teraboxapp.com/",
          "Accept-Encoding": "identity",
          "Accept": "*/*"
        },
        maxRedirects: 0,
        validateStatus: (s) => true
      });
      
      console.log("Hop 2 Status:", hop2Res.status);
      console.log("Hop 2 Location:", hop2Res.headers.location);
      console.log("Hop 2 Content-Type:", hop2Res.headers["content-type"]);
      
      if (hop2Res.status >= 300 && hop2Res.status < 400 && hop2Res.headers.location) {
        // Hop 3: Final redirect check
        currentUrl = hop2Res.headers.location;
        console.log("\nHop 3: Requesting:", currentUrl.substring(0, 150) + "...");
        
        const hop3Res = await axios.get(currentUrl, {
          headers: {
            "Cookie": cookieStr,
            "User-Agent": UA,
            "Referer": "https://www.teraboxapp.com/",
            "Accept-Encoding": "identity",
            "Accept": "*/*"
          },
          maxRedirects: 0,
          validateStatus: (s) => true
        });
        
        console.log("Hop 3 Status:", hop3Res.status);
        console.log("Hop 3 Location:", hop3Res.headers.location || "none");
        console.log("Hop 3 Content-Type:", hop3Res.headers["content-type"]);
      }
    }
  } catch (err) {
    console.error("Error:", err.message);
  }
}

test();
