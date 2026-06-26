const axios = require('axios');
const { encryptStreamToken } = require('./terabox');
const { selectWorkerUrl } = require('./workerPool');

/**
 * Generates HLS Master Playlist containing variants for different qualities.
 * @param {string} protocol - Request protocol (http or https)
 * @param {string} host - Host header (e.g., api.terastream.xyz)
 * @param {string} videoId - Unique Firebase video ID
 * @returns {string} Master M3U8 playlist content
 */
function generateMasterPlaylist(protocol, host, videoId, token = '') {
  const baseUrl = `${protocol}://${host}`;
  const tokenParam = token ? `&token=${encodeURIComponent(token)}` : '';
  return `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,NAME="360p"
${baseUrl}/api/video/hls/playlist?id=${videoId}&quality=M3U8_AUTO_360${tokenParam}
#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=854x480,NAME="480p"
${baseUrl}/api/video/hls/playlist?id=${videoId}&quality=M3U8_AUTO_480${tokenParam}
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,NAME="720p"
${baseUrl}/api/video/hls/playlist?id=${videoId}&quality=M3U8_AUTO_720${tokenParam}
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,NAME="1080p"
${baseUrl}/api/video/hls/playlist?id=${videoId}&quality=M3U8_AUTO_1080${tokenParam}
`;
}

/**
 * Fetches the raw quality M3U8 from TeraBox, rewrites segment URLs, and returns it.
 * @param {object} videoData - Cached video doc from Firestore
 * @param {string} quality - TeraBox HLS quality type (M3U8_AUTO_360, M3U8_AUTO_480, etc.)
 * @param {string} activeNdus - Active session cookie to authenticate request
 * @param {string} protocol - Request protocol (http or https)
 * @param {string} host - Host header
 * @returns {Promise<string>} Rewritten M3U8 content
 */
async function fetchAndRewritePlaylist(videoData, quality, activeNdus, protocol, host) {
  const { shortUrl, uk, shareid, fs_id, sign, timestamp } = videoData;

  if (!shortUrl || !uk || !shareid || !fs_id || !sign || !timestamp) {
    throw new Error("Missing parameters for HLS streaming. Re-parse may be required.");
  }

  // Construct TeraBox share streaming API endpoint
  const teraStreamingUrl = `https://www.terabox.com/share/streaming?app_id=250528&shorturl=${shortUrl}&uk=${uk}&shareid=${shareid}&fid=${fs_id}&type=${quality}&timestamp=${timestamp}&sign=${encodeURIComponent(sign)}&channel=0&clienttype=0&web=1`;

  // Determine proxy configuration
  const customProxy = selectWorkerUrl();
  let streamBaseUrl = `${protocol}://${host}/api/video/stream`;
  let finalFetchUrl = teraStreamingUrl;

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer': 'https://www.terabox.com/',
  };

  if (customProxy) {
    streamBaseUrl = customProxy.replace(/\/$/, '');
    
    // Encrypt the streaming API URL to route it through the CF Worker proxy
    const tokenPayload = JSON.stringify({ dlink: teraStreamingUrl, ndus: activeNdus });
    const token = encryptStreamToken(tokenPayload);
    finalFetchUrl = `${streamBaseUrl}?token=${encodeURIComponent(token)}&file_name=playlist.m3u8`;
  } else {
    if (activeNdus) {
      headers['Cookie'] = `ndus=${activeNdus}; lang=en;`;
    }
  }

  console.log(`[HLS Utility] Fetching raw playlist from:`, finalFetchUrl);

  const response = await axios.get(finalFetchUrl, {
    headers,
    timeout: 15000 // 15s to allow proxy traversal
  });

  const responseData = response.data;

  // Check if API returned JSON error (e.g. signature expired, errno: 130)
  if (responseData && typeof responseData === 'object') {
    const errno = responseData.errno ?? responseData.code ?? -1;
    if (errno !== 0) {
      throw new Error(`TeraBox streaming API returned error: ${responseData.errmsg || 'Unknown error'} (code ${errno})`);
    }
  }

  // If response is not a valid M3U8 playlist, throw error
  const playlistStr = String(responseData);
  if (!playlistStr.startsWith('#EXTM3U')) {
    throw new Error(`Invalid HLS playlist content format returned: ${playlistStr.substring(0, 100)}`);
  }

  console.log(`[HLS Utility] Rewriting HLS segment links to route through proxy: ${streamBaseUrl}`);

  // Rewrite segment URLs in the playlist
  const lines = playlistStr.split('\n');
  const rewrittenLines = lines.map(line => {
    const trimmed = line.trim();
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      // Create secure encrypted stream proxy token for the segment
      const tokenPayload = JSON.stringify({ dlink: trimmed, ndus: activeNdus });
      const token = encryptStreamToken(tokenPayload);
      return `${streamBaseUrl}?token=${encodeURIComponent(token)}&file_name=segment.ts`;
    }
    return line;
  });

  return rewrittenLines.join('\n');
}

module.exports = {
  generateMasterPlaylist,
  fetchAndRewritePlaylist
};
