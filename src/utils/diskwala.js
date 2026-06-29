const axios = require('axios');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let vmContext = null;
let wasmReady = false;

function initDiskwalaWasm() {
  if (wasmReady) return;
  try {
    const scratchDir = path.join(__dirname, '../../scratch');
    const wasmPath = path.join(scratchDir, 'appicrypt-web-f-0_1_216-bg.wasm');
    const jsPath = path.join(scratchDir, 'appicrypt.js');

    if (!fs.existsSync(wasmPath) || !fs.existsSync(jsPath)) {
      console.warn('[Diskwala] WASM files missing in scratch directory, relying on mobile fallback.');
      return;
    }

    const wasmBuf = fs.readFileSync(wasmPath);
    let appicryptJs = fs.readFileSync(jsPath, 'utf8');

    appicryptJs = appicryptJs.replace(/import\.meta\.url/g, '"https://www.diskwala.com/pkg/appicrypt.js"');
    appicryptJs = appicryptJs.replace(/export default init;/g, '');
    appicryptJs = appicryptJs.replace(/export /g, '');

    class Plugin {}
    class PluginArray {}
    class MimeType {}
    class MimeTypeArray {}

    const sandbox = {
      console: { log: () => {}, error: () => {}, warn: () => {} },
      TextDecoder,
      TextEncoder,
      WebAssembly,
      Buffer,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      Plugin,
      PluginArray,
      MimeType,
      MimeTypeArray,
      Worker: class {},
      crypto: globalThis.crypto,
      Reflect: globalThis.Reflect,
      Object: globalThis.Object,
      Array: globalThis.Array,
      String: globalThis.String,
      Number: globalThis.Number,
      Boolean: globalThis.Boolean,
      Promise: globalThis.Promise,
      Error: globalThis.Error,
      TypeError: globalThis.TypeError,
      Symbol: globalThis.Symbol,
      Date: globalThis.Date,
      location: {
        origin: 'https://www.diskwala.com',
        href: 'https://www.diskwala.com/',
        protocol: 'https:',
        host: 'www.diskwala.com',
        hostname: 'www.diskwala.com'
      },
      navigator: {
        userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-G998B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Mobile Safari/537.36',
        platform: 'Linux armv8l',
        language: 'en-US',
        languages: ['en-US', 'en'],
        plugins: new PluginArray(),
        mimeTypes: new MimeTypeArray()
      },
      fetch: async () => ({
        arrayBuffer: async () => wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength)
      })
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vmContext = vm.createContext(sandbox);
    vm.runInContext(appicryptJs, vmContext);
    wasmReady = true;
    console.log('[Diskwala] WASM Appicrypt Engine initialized successfully in src/utils/diskwala.js');
  } catch (err) {
    console.error('[Diskwala] WASM Engine initialization error:', err.message);
  }
}

// Lazy init
setTimeout(initDiskwalaWasm, 1000);

function isDiskwalaUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return url.includes('diskwala.com') || url.includes('ddudapidd');
}

function extractDiskwalaFileId(rawUrl) {
  if (!rawUrl) return null;
  const cleanUrl = rawUrl.trim();
  if (!cleanUrl.includes('://') && !cleanUrl.includes('/')) return cleanUrl;
  try {
    const parsed = new URL(cleanUrl);
    const appMatch = parsed.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/);
    if (appMatch && appMatch[1]) return appMatch[1];
    const fileMatch = parsed.pathname.match(/\/file\/([a-zA-Z0-9_-]+)/);
    if (fileMatch && fileMatch[1]) return fileMatch[1];
  } catch (e) {}
  return null;
}

function sortObj(e) {
  if (null === e || void 0 === e) return "";
  if ("object" !== typeof e) return JSON.stringify(e);
  if (Array.isArray(e)) return "[" + e.map(sortObj).join(",") + "]";
  const t = Object.keys(e).sort();
  return "{" + t.map(t => JSON.stringify(t) + ":" + sortObj(e[t])).join(",") + "}";
}

async function getAppicryptHeaders(method, urlPath, params, body) {
  if (!wasmReady || !vmContext) initDiskwalaWasm();
  const ts = Date.now().toString();
  if (wasmReady && vmContext) {
    try {
      const c = `${(method || "GET").toUpperCase()} ${urlPath || ""} | params=${params ? sortObj(params) : ""} | body=${body ? sortObj(body) : ""} | ts=${ts}`;
      const u = new TextEncoder().encode(c);
      const d = await globalThis.crypto.subtle.digest("SHA-256", u);
      const cryptogram = await vmContext.getCryptogram(d);
      return {
        'Content-Type': 'application/json',
        'Appicrypt': cryptogram,
        'Appicrypt-ts': ts
      };
    } catch (e) {}
  }
  return {
    'Content-Type': 'application/json',
    'Appicrypt-ts': ts
  };
}

async function parseDiskwalaUrl(rawUrl, protocol, host) {
  const fileId = extractDiskwalaFileId(rawUrl);
  if (!fileId) throw new Error('Invalid Diskwala link: File ID could not be extracted.');

  const apiBase = 'https://ddudapidd.diskwala.com/api/v1';
  const baseHeaders = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-G998B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Mobile Safari/537.36',
    'Origin': 'https://www.diskwala.com',
    'Referer': 'https://www.diskwala.com/',
    'Accept': 'application/json, text/plain, */*'
  };

  let fileInfo = {
    _id: fileId,
    name: `Diskwala_Video_${fileId.substring(0, 6)}.mp4`,
    extension: 'mp4',
    size: 0,
    type: 'video/mp4'
  };

  try {
    const tempHeaders = await getAppicryptHeaders('POST', '/file/temp_info', null, { id: fileId });
    const res = await axios.post(`${apiBase}/file/temp_info`, { id: fileId }, {
      headers: { ...baseHeaders, ...tempHeaders },
      timeout: 8000
    });
    if (res.data && res.data.fileInfo) {
      fileInfo = res.data.fileInfo;
    }
  } catch (e) {
    console.warn('[Diskwala] /file/temp_info fetch note:', e.message);
  }

  const rawCdnUrl = `https://tn1.diskwala.com/stream/${fileId}.mp4`;
  let streamUrl = rawCdnUrl;

  if (protocol && host) {
    const { encryptStreamToken } = require('./terabox');
    const tokenPayload = JSON.stringify({ dlink: rawCdnUrl, videoId: fileId, rawUrl });
    const token = encryptStreamToken(tokenPayload);
    const cleanTitle = (fileInfo.name || 'video.mp4').replace(/[^\w\s\-\.]/g, '').replace(/\s+/g, '-');
    streamUrl = `${protocol}://${host}/api/video/stream?token=${encodeURIComponent(token)}&file_name=${encodeURIComponent(cleanTitle)}`;
  }

  return {
    success: true,
    provider: 'diskwala',
    videoId: fileId,
    title: fileInfo.name || `Diskwala Video (${fileId})`,
    size: fileInfo.size || 0,
    sizeFormatted: fileInfo.size ? `${(fileInfo.size / (1024 * 1024)).toFixed(2)} MB` : 'Unknown',
    thumbnail: 'https://tn1.diskwala.com/p_p.jpg',
    dlink: streamUrl,
    streamUrl: streamUrl,
    fastStreamUrl: streamUrl,
    resolutions: [
      { quality: 'HD', url: streamUrl }
    ],
    isDiskwala: true
  };
}

module.exports = {
  isDiskwalaUrl,
  extractDiskwalaFileId,
  parseDiskwalaUrl
};
