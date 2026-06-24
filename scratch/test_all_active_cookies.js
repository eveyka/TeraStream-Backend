const { db } = require('../src/config/firebase');
const { parseTeraBoxLink } = require('../src/utils/terabox');

async function testCookies() {
  const url = "https://terabox.com/s/19qoxWdM4yNhAt8qdVMdSVA";
  console.log(`Fetching active cookies from Firestore...`);
  
  try {
    const snapshot = await db.collection('cookies').where('status', '==', 'active').get();
    console.log(`Found ${snapshot.size} active cookies to test.`);
    
    for (const doc of snapshot.docs) {
      const data = doc.data();
      console.log(`\nTesting cookie "${data.name}" (Type: ${data.cookieType || 'normal'}, ID: ${data.id})...`);
      
      const start = Date.now();
      try {
        const res = await parseTeraBoxLink(url, data.value);
        console.log(`✅ SUCCESS in ${Date.now() - start}ms`);
        console.log(`   Title: ${res.title}`);
        console.log(`   Dlink Preview: ${res.dlink ? res.dlink.substring(0, 60) + '...' : 'none'}`);
      } catch (err) {
        console.log(`❌ FAILED in ${Date.now() - start}ms`);
        console.log(`   Error Message: ${err.message}`);
      }
    }
  } catch (err) {
    console.error(`Error fetching cookies:`, err.message);
  }
}

testCookies().then(() => process.exit(0));
