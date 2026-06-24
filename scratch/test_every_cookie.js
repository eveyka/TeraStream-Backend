const { db } = require('../src/config/firebase');
const { parseTeraBoxLink } = require('../src/utils/terabox');

async function testEveryCookie() {
  const url = "https://terabox.com/s/19qoxWdM4yNhAt8qdVMdSVA";
  console.log(`Fetching all cookies from Firestore...`);
  
  try {
    const snapshot = await db.collection('cookies').get();
    console.log(`Found ${snapshot.size} cookies total to test.`);
    
    for (const doc of snapshot.docs) {
      const data = doc.data();
      console.log(`\nTesting cookie "${data.name}" (Status: ${data.status}, Type: ${data.cookieType || 'normal'}, ID: ${data.id})...`);
      
      const start = Date.now();
      try {
        const res = await parseTeraBoxLink(url, data.value);
        console.log(`✅ SUCCESS in ${Date.now() - start}ms`);
        console.log(`   Title: ${res.title}`);
        console.log(`   Dlink: ${res.dlink ? 'YES' : 'NONE'}`);
        // If it succeeds, let's update it back to active!
        if (data.status !== 'active') {
          console.log(`   Updating status back to active in DB...`);
          await db.collection('cookies').doc(data.id).update({
            status: 'active',
            failCount: 0,
            updatedAt: new Date()
          });
        }
      } catch (err) {
        console.log(`❌ FAILED in ${Date.now() - start}ms`);
        console.log(`   Error: ${err.message}`);
      }
    }
  } catch (err) {
    console.error(`Error:`, err.message);
  }
}

testEveryCookie().then(() => process.exit(0));
