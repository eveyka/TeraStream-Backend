const axios = require('axios');

async function findJsToken() {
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

    // Search for "jsToken"
    const regexJsToken = /"jsToken"\s*:\s*"([^"]+)"/i;
    const match = html.match(regexJsToken);
    if (match) {
      console.log("Found jsToken in HTML:", match[1]);
    } else {
      console.log("jsToken literal not found in HTML.");
    }

    // Print all occurrences of 'token' or similar scripts
    const lines = html.split('\n');
    lines.forEach((line, index) => {
      if (line.toLowerCase().includes('token')) {
        console.log(`Line ${index + 1}: ${line.trim().substring(0, 150)}`);
      }
    });

  } catch (err) {
    console.error("Error fetching share page:", err.message);
  }
}

findJsToken().then(() => process.exit(0));
