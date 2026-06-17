const admin = require('firebase-admin');
const path = require('path');

process.env.NODE_ENV = 'development';
require('dotenv').config({ path: path.join(__dirname, '../.env') });

let pkey = process.env.FIREBASE_PRIVATE_KEY;
if (pkey) {
  pkey = pkey.trim().replace(/^["']|["']$/g, '').replace(/\\n/g, '\n');
}
const serviceAccount = {
  projectId: process.env.FIREBASE_PROJECT_ID,
  clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
  privateKey: pkey,
};

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

async function runTest() {
  try {
    console.log('Testing single order by parsedAt...');
    const q1 = await db.collection('videos').orderBy('parsedAt', 'desc').limit(5).get();
    console.log(`Success! Found ${q1.size} videos.`);

    console.log('Testing composite order by viewsCount and parsedAt...');
    try {
      const q2 = await db.collection('videos').orderBy('viewsCount', 'desc').orderBy('parsedAt', 'desc').limit(5).get();
      console.log(`Success! Found ${q2.size} videos.`);
    } catch (err) {
      console.warn(`Composite query failed as expected: ${err.message}`);
    }

    console.log('Testing single order by viewsCount...');
    const q3 = await db.collection('videos').orderBy('viewsCount', 'desc').limit(5).get();
    console.log(`Success! Found ${q3.size} videos.`);
  } catch (err) {
    console.error('Query Failed with Error:');
    console.error(err);
  }
  process.exit(0);
}

runTest();
