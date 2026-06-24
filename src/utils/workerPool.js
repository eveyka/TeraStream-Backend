/**
 * Cloudflare Worker Pool — Round-Robin Load Balancer with Failover Support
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

// Temporary blacklist Map to track failing/unhealthy workers
// Keys are normalized worker URLs, values are expiry timestamps (ms)
const blacklistedWorkers = new Map();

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
 * Places a worker on the blacklist for a 5-minute cooldown period.
 * @param {string} url - The worker URL to blacklist.
 */
function blacklistWorker(url) {
  if (!url) return;
  const normalizedUrl = url.trim().replace(/\/$/, '');
  const expiry = Date.now() + 5 * 60 * 1000; // 5 minutes in milliseconds
  blacklistedWorkers.set(normalizedUrl, expiry);
  console.warn(`[WorkerPool] Worker added to blacklist (5 min TTL): ${normalizedUrl}`);
}

/**
 * Checks if a worker URL is currently blacklisted.
 * @param {string} url - The worker URL to check.
 * @returns {boolean}
 */
function isWorkerBlacklisted(url) {
  if (!url) return true;
  const normalizedUrl = url.trim().replace(/\/$/, '');
  if (blacklistedWorkers.has(normalizedUrl)) {
    const expiry = blacklistedWorkers.get(normalizedUrl);
    if (Date.now() < expiry) {
      return true;
    }
    // Cooldown elapsed, clean up the Map entry
    blacklistedWorkers.delete(normalizedUrl);
  }
  return false;
}

/**
 * Selects the next healthy worker URL using round-robin.
 * If all workers are blacklisted, falls back to the first available worker.
 */
function selectWorkerUrl() {
  if (workers.length === 0) {
    initPool();
  }
  
  if (workers.length === 0) {
    return process.env.STREAM_PROXY_URL || '';
  }

  // Try to find a non-blacklisted worker in the pool
  for (let i = 0; i < workers.length; i++) {
    const candidate = workers[currentIndex];
    currentIndex = (currentIndex + 1) % workers.length;

    if (!isWorkerBlacklisted(candidate)) {
      console.log(`[WorkerPool] Selected healthy worker [Index: ${currentIndex === 0 ? workers.length - 1 : currentIndex - 1}]: ${candidate}`);
      return candidate;
    }
  }

  // Fallback if all workers are blacklisted
  const fallback = workers[0];
  console.warn(`[WorkerPool] WARNING: All workers in pool are blacklisted. Falling back to: ${fallback}`);
  return fallback;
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
  initPool,
  blacklistWorker,
  isWorkerBlacklisted
};
