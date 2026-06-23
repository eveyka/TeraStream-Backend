require('dotenv').config();
const { selectWorkerUrl, getWorkerPool } = require('../src/utils/workerPool');

console.log("=== Testing Worker Pool ===");
console.log("Initial pool:", getWorkerPool());

console.log("\nSimulating 5 selections (Round-Robin):");
for (let i = 1; i <= 5; i++) {
  console.log(`Selection ${i}:`, selectWorkerUrl());
}

console.log("\nSetting temporary env vars to simulate multiple workers...");
process.env.STREAM_PROXY_URL_2 = "https://worker2.cloudflare.dev";
process.env.STREAM_PROXY_URL_3 = "https://worker3.cloudflare.dev";

// Re-initialize pool
const { initPool } = require('../src/utils/workerPool');
initPool();

console.log("Updated pool:", getWorkerPool());

console.log("\nSimulating 10 selections with updated pool:");
for (let i = 1; i <= 10; i++) {
  console.log(`Selection ${i}:`, selectWorkerUrl());
}

console.log("\n=== Test Finished ===");
