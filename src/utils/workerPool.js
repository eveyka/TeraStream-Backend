/**
 * Cloudflare Worker Pool — Round-Robin Load Balancer
 *
 * Reads worker URLs from environment variables:
 *   STREAM_PROXY_URL    → Worker 1 (primary, existing)
 *   STREAM_PROXY_URL_2  → Worker 2 (new account)
 *   STREAM_PROXY_URL_3  → Worker 3 (new account)
 *   ...
 *   STREAM_PROXY_URL_10 → Worker 10
 */

let workers = [];
let currentIndex = 0;

function initPool() {
  const pool = [];
  
  // 1. Primary worker
  if (process.env.STREAM_PROXY_URL) {
    pool.push(process.env.STREAM_PROXY_URL.trim());
  }
  
  // 2. Additional workers: STREAM_PROXY_URL_2, STREAM_PROXY_URL_3, ...
  for (let i = 2; i <= 10; i++) {
    const envKey = `STREAM_PROXY_URL_${i}`;
    if (process.env[envKey]) {
      pool.push(process.env[envKey].trim());
    }
  }

  // Clean and filter
  workers = pool.filter(url => url && url.startsWith('http'));
  console.log(`[WorkerPool] Initialized pool with ${workers.length} workers.`);
  workers.forEach((w, index) => {
    console.log(`  Worker ${index + 1}: ${w}`);
  });
}

/**
 * Selects the next worker URL using round-robin.
 * If no worker is configured, falls back to process.env.STREAM_PROXY_URL.
 */
function selectWorkerUrl() {
  if (workers.length === 0) {
    initPool();
  }
  
  if (workers.length === 0) {
    return process.env.STREAM_PROXY_URL || '';
  }
  
  const selected = workers[currentIndex];
  currentIndex = (currentIndex + 1) % workers.length;
  console.log(`[WorkerPool] Selected worker [Index: ${currentIndex}]: ${selected}`);
  return selected;
}

/**
 * Retrieves list of all registered worker URLs.
 */
function getWorkerPool() {
  if (workers.length === 0) {
    initPool();
  }
  return [...workers];
}

module.exports = {
  selectWorkerUrl,
  getWorkerPool,
  initPool
};
