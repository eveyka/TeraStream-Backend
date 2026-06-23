require('dotenv').config();
const terabox = require('../src/utils/terabox');

console.log("=== Testing Terabox Module Import ===");
console.log("Exported functions:", Object.keys(terabox));

try {
  console.log("Testing buildProxyStreamUrl...");
  const url = terabox.buildProxyStreamUrl("https", "api.terastream.xyz", "https://d.pcs.baidu.com/file/example", "some_ndus", "My Video.mp4");
  console.log("Generated proxy URL:", url);
  console.log("Import and basic test PASSED!");
} catch (err) {
  console.error("Test failed with error:", err);
}
