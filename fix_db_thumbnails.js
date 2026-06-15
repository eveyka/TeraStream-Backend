const admin = require('firebase-admin');
const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

async function fixThumbnails() {
  const snapshot = await db.collection('videos').get();
  if (snapshot.empty) {
    console.log("No videos found in Firestore!");
    return;
  }

  let count = 0;
  console.log(`Processing ${snapshot.size} videos...`);
  
  for (const doc of snapshot.docs) {
    const data = doc.data();
    if (data.thumbnail && data.thumbnail.includes('pub-2f9b1b03585c4c2e1414dd0e60536272.r2.dev')) {
      const newThumbnail = data.thumbnail.replace(
        'pub-2f9b1b03585c4c2e1414dd0e60536272.r2.dev',
        'pub-779fcd2844564f4c9dfcb4f210429305.r2.dev'
      );
      
      await doc.ref.update({ thumbnail: newThumbnail });
      console.log(`Updated video ID: ${doc.id}`);
      console.log(`  Old: ${data.thumbnail}`);
      console.log(`  New: ${newThumbnail}`);
      count++;
    }
  }
  
  console.log(`\nSuccessfully updated ${count} video thumbnails to the new R2 domain!`);
}

fixThumbnails().catch(console.error);
