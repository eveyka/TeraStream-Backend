const axios = require('axios');

async function findSignatures() {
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

    // 1. Search for hex strings of length 40
    const hex40Regex = /\b[a-f0-9]{40}\b/g;
    const matches = html.match(hex40Regex) || [];
    console.log(`Found ${matches.length} hex strings of length 40:`);
    matches.forEach(m => {
      const idx = html.indexOf(m);
      console.log(`- Match: ${m} at index ${idx}. Context: ${html.substring(idx - 40, idx + 80)}`);
    });

    // 2. Search for "sign" inside script tags or JSON
    const signKeywords = [/sign\s*:\s*"([^"]+)"/gi, /"sign"\s*:\s*"([^"]+)"/gi, /sign\s*=\s*"([^"]+)"/gi];
    signKeywords.forEach((regex, i) => {
      let m;
      while ((m = regex.exec(html)) !== null) {
        console.log(`Keyword match ${i}: ${m[0]}`);
      }
    });

  } catch (err) {
    console.error("Error:", err.message);
  }
}

findSignatures().then(() => process.exit(0));
