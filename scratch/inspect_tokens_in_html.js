const axios = require('axios');

async function inspectTokens() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  const cookieVal = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  const cookieStr = `ndus=${cookieVal}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  const sharePage = `https://www.teraboxapp.com/sharing/link?surl=${shorturl}`;
  try {
    const htmlRes = await axios.get(sharePage, {
      timeout: 10000,
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      }
    });
    
    const html = htmlRes.data;
    console.log("HTML length:", html.length);

    const checkToken = (term) => {
      const idx = html.indexOf(term);
      if (idx !== -1) {
        console.log(`Found "${term}" at index ${idx}. Snippet: ${html.substring(idx - 50, idx + 150)}`);
      } else {
        console.log(`"${term}" NOT found.`);
      }
    };

    checkToken("jsToken");
    checkToken("pcftoken");
    checkToken("fnjs");
    checkToken("token");
    checkToken("sign");

  } catch (err) {
    console.error("Error:", err.message);
  }
}

inspectTokens().then(() => process.exit(0));
