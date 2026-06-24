const axios = require('axios');
const https = require('https');
const http = require('http');

// Use the legacy proxy directly to parse the link and get the dlink
const url = 'https://1024terabox.com/s/1ayd1t_pKVpvUabA1JPnBEQ';
const ndus = 'YQCXBX8peHuiwNPtDrvI3lrARJwrTpMBnQHt3oDn';
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

async function run() {
  try {
    console.log('1. Fetching parsed data via legacy proxy...');
    const proxyUrl = `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=ayd1t_pKVpvUabA1JPnBEQ&raw=1`;
    const proxyRes = await axios.get(proxyUrl, {
      headers: { "Cookie": `ndus=${ndus};`, "User-Agent": UA }
    });
    
    const upstream = proxyRes.data?.upstream || proxyRes.data?.data;
    if (!upstream || !upstream.list || upstream.list.length === 0) {
      console.log("❌ Legacy proxy failed to return file list:", JSON.stringify(proxyRes.data));
      return;
    }
    
    const file = upstream.list[0];
    const dlink = file.dlink;
    console.log('Original dlink:', dlink);

    // Replace initial host with www.teraboxapp.com
    const dlinkUrl = new URL(dlink);
    dlinkUrl.host = 'www.teraboxapp.com';
    let currentUrl = dlinkUrl.href;
    console.log('Modified starting URL:', currentUrl);

    console.log('\n2. Tracing redirect hops with bypass...');

    const headers = {
      'User-Agent': UA,
      'Cookie': `ndus=${ndus}; lang=en;`,
      'Referer': 'https://www.terabox.com/'
    };

    const followHops = async (targetUrl, hopCount = 1) => {
      if (hopCount > 10) {
        console.error('Too many hops!');
        return;
      }
      
      console.log(`\nHop ${hopCount}: Requesting ${targetUrl.substring(0, 120)}...`);
      const parsedUrl = new URL(targetUrl);
      const isHttps = parsedUrl.protocol === 'https:';
      const requestLib = isHttps ? https : http;

      return new Promise((resolve) => {
        const req = requestLib.request(targetUrl, {
          method: 'GET',
          headers,
          timeout: 8000
        }, async (res) => {
          console.log(`Hop ${hopCount} Response Status:`, res.statusCode);
          console.log(`Hop ${hopCount} Headers:`, JSON.stringify(res.headers, null, 2));

          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            let nextUrl = res.headers.location;
            if (!nextUrl.startsWith('http')) {
              nextUrl = new URL(nextUrl, targetUrl).href;
            }
            
            // DYNAMIC BYPASS: If the redirect points to 1024tera.com or 1024terabox.com, replace it!
            const nextUrlObj = new URL(nextUrl);
            if (nextUrlObj.host.includes('1024tera')) {
              console.log(`[Bypass] Swapping redirect host ${nextUrlObj.host} with www.teraboxapp.com`);
              nextUrlObj.host = 'www.teraboxapp.com';
              nextUrl = nextUrlObj.href;
            }

            req.destroy();
            resolve(await followHops(nextUrl, hopCount + 1));
          } else {
            // Read snippet
            let buffer = '';
            res.on('data', (chunk) => {
              buffer += chunk.toString('utf8');
              if (buffer.length > 500) {
                req.destroy();
                resolve({ status: res.statusCode, headers: res.headers, body: buffer });
              }
            });
            res.on('end', () => {
              resolve({ status: res.statusCode, headers: res.headers, body: buffer });
            });
          }
        });

        req.on('error', (err) => {
          console.error(`Hop ${hopCount} request error:`, err.message);
          resolve(null);
        });

        req.end();
      });
    };

    const finalRes = await followHops(currentUrl);
    if (finalRes) {
      console.log('\n--------------------------------------------');
      console.log('FINAL RESPONSE RESULTS:');
      console.log('Status:', finalRes.status);
      console.log('Headers:', finalRes.headers);
      console.log('Body snippet (first 300 chars):', finalRes.body.substring(0, 300));
    }

  } catch (err) {
    console.error('FAILED!', err.message);
  }
}

run().then(() => process.exit(0));
