const admin = require('firebase-admin');
const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

async function checkThubmnails() {
  const snapshot = await db.collection('videos').orderBy('parsedAt', 'desc').limit(10).get();
  if (snapshot.empty) {
    console.log("No videos found");
    return;
  }
  snapshot.forEach(doc => {
    const data = doc.data();
    console.log(`ID: ${doc.id}`);
    console.log(`Title: ${data.title}`);
    console.log(`Thumbnail: ${data.thumbnail}`);
    console.log(`ParsedAt: ${data.parsedAt ? data.parsedAt.toDate() : 'N/A'}`);
    console.log('-------------------------------------------');
  });
}

checkThubmnails().catch(console.error);
