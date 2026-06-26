const fs = require('fs');
const path = require('path');

function getRandomViews() {
  return Math.floor(Math.random() * 1501) + 500; // Random number between 500 and 2000
}

// ─── 1. Reset local JSON ────────────────────────────────────────────────────
const DB_PATH = path.join(__dirname, 'data', 'videos.json');
try {
  if (fs.existsSync(DB_PATH)) {
    const raw = fs.readFileSync(DB_PATH, 'utf-8');
    const videos = JSON.parse(raw);

    const updatedVideos = videos.map((video) => {
      const newViews = getRandomViews();
      console.log(`📹 "${video.title}" → ${video.viewsCount} → ${newViews}`);
      return { ...video, viewsCount: newViews };
    });

    fs.writeFileSync(DB_PATH, JSON.stringify(updatedVideos, null, 2), 'utf-8');
    console.log(`\n✅ Local JSON updated: ${updatedVideos.length} videos views set randomly between 500-2000.\n`);
  } else {
    console.log('ℹ️ data/videos.json not found, skipping local json views random set.');
  }
} catch (err) {
  console.error('❌ Local JSON error:', err.message);
}

// ─── 2. Reset Firestore ─────────────────────────────────────────────────────
let admin;
try {
  admin = require('firebase-admin');
} catch (e) {
  console.log('⚠️ firebase-admin not found, skipping Firestore update.');
  process.exit(0);
}

require('dotenv').config();

async function updateFirestore() {
  if (!admin.apps.length) {
    const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (serviceAccountPath && fs.existsSync(serviceAccountPath)) {
      admin.initializeApp({
        credential: admin.credential.cert(require(path.resolve(serviceAccountPath)))
      });
    } else if (process.env.FIREBASE_PROJECT_ID) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n')
        })
      });
    } else {
      console.log('⚠️ No Firebase credentials found. Only local JSON was updated.');
      return;
    }
  }

  const db = admin.firestore();
  const videosRef = db.collection('videos');
  const snapshot = await videosRef.get();

  if (snapshot.empty) {
    console.log('⚠️ No videos found in Firestore.');
    return;
  }

  let count = 0;
  let batch = db.batch();
  
  for (const doc of snapshot.docs) {
    const title = doc.data().title || 'Untitled';
    const oldViews = doc.data().viewsCount || 0;
    const newViews = getRandomViews();
    console.log(`🔥 Firestore: "${title}" → ${oldViews} → ${newViews}`);
    batch.update(doc.ref, { viewsCount: newViews });
    count++;
    
    // Split into batches of 400 to avoid Firestore limits (max 500)
    if (count % 400 === 0) {
      await batch.commit();
      batch = db.batch();
      console.log(`[Firestore] Committed batch of 400 updates...`);
    }
  }

  if (count % 400 !== 0) {
    await batch.commit();
  }
  
  console.log(`\n✅ Firestore updated: ${count} videos views set randomly between 500-2000!`);
}

updateFirestore().catch(err => {
  console.error('❌ Firestore update error:', err.message);
  process.exit(1);
});
