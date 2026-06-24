const { parseTeraBoxLink } = require('../src/utils/terabox');

async function test() {
  const shorturl = "9qoxWdM4yNhAt8qdVMdSVA";
  // Sample ndus cookie from test_play_stream.js
  const ndus = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";

  console.log("=== Testing local parseTeraBoxLink with mobile emulation ===");
  try {
    const result = await parseTeraBoxLink(shorturl, ndus);
    console.log("RESULT SUCCESS:", JSON.stringify(result, null, 2));
  } catch (err) {
    console.error("RESULT FAILED:", err.message);
  }
}

test();
