/**
 * Cloudflare Worker Pool — Round-Robin Load Balancer with Failover Health Checks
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

  // Clean and map to worker state objects
  const uniqueUrls = [...new Set(pool.filter(url => url && url.startsWith('http')))];
  
  workers = uniqueUrls.map(url => ({
    url,
    status: 'healthy',
    failCount: 0,
    disableUntil: 0
  }));

  console.log(`[WorkerPool] Initialized pool with ${workers.length} workers.`);
  workers.forEach((w, index) => {
    console.log(`  Worker ${index + 1}: ${w.url} (${w.status})`);
  });
}

/**
 * Selects the next worker URL using round-robin, filtering out unhealthy workers.
 * Fallback to any worker if all are marked unhealthy.
 */
function selectWorkerUrl() {
  if (workers.length === 0) {
    initPool();
  }
  
  if (workers.length === 0) {
    return process.env.STREAM_PROXY_URL || '';
  }

  const now = Date.now();
  
  // Clean expired cooldowns
  workers.forEach(w => {
    if (w.status === 'unhealthy' && now >= w.disableUntil) {
      w.status = 'healthy';
      w.failCount = 0;
      console.log(`[WorkerPool] Worker ${w.url} cooldown expired. Resetting status to healthy.`);
    }
  });

  // Filter healthy/active workers
  const healthyPool = workers.filter(w => w.status === 'healthy');
  const poolToUse = healthyPool.length > 0 ? healthyPool : workers;

  const selectedObj = poolToUse[currentIndex % poolToUse.length];
  currentIndex = (currentIndex + 1) % poolToUse.length;
  
  console.log(`[WorkerPool] Selected worker [Index: ${currentIndex}]: ${selectedObj.url} (${selectedObj.status})`);
  return selectedObj.url;
}

/**
 * Records a failure for a specific worker URL.
 * Disables the worker for 10 minutes if 3 consecutive failures occur.
 */
function recordWorkerFailure(url) {
  if (workers.length === 0) initPool();
  const cleanUrl = (url || '').trim();
  const worker = workers.find(w => w.url === cleanUrl);
  if (!worker) return;

  worker.failCount += 1;
  console.log(`[WorkerPool] Logged failure for ${cleanUrl}. Fail count: ${worker.failCount}/3`);
  
  if (worker.failCount >= 3) {
    worker.status = 'unhealthy';
    worker.disableUntil = Date.now() + 10 * 60 * 1000; // 10 minutes cooldown
    console.warn(`[WorkerPool] Worker ${cleanUrl} disabled for 10 minutes due to consecutive failures.`);
  }
}

/**
 * Records a successful request for a worker URL, resetting its failCount.
 */
function recordWorkerSuccess(url) {
  if (workers.length === 0) initPool();
  const cleanUrl = (url || '').trim();
  const worker = workers.find(w => w.url === cleanUrl);
  if (!worker) return;

  if (worker.failCount > 0 || worker.status !== 'healthy') {
    console.log(`[WorkerPool] Worker ${cleanUrl} succeeded. Resetting statistics.`);
    worker.failCount = 0;
    worker.status = 'healthy';
    worker.disableUntil = 0;
  }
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
  recordWorkerFailure,
  recordWorkerSuccess,
  initPool
};
