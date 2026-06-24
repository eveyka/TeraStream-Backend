const { db } = require('../src/config/firebase');

async function run() {
  console.log('Querying Firestore cookies...');
  try {
    const snapshot = await db.collection('cookies').get();
    console.log(`Found ${snapshot.size} cookies:`);
    snapshot.forEach(doc => {
      const data = doc.data();
      console.log(`- ID: ${data.id}, Name: ${data.name}, Type: ${data.cookieType}, Status: ${data.status}`);
      console.log(`  Value: ${data.value}`);
      console.log(`  Stats: success=${data.successCount}, fail=${data.failCount}`);
    });
  } catch (err) {
    console.error('Error querying cookies:', err.message);
  }
}

run();
