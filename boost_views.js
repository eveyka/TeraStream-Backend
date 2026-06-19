/**
 * boost_views.js
 * 1. Boosts local videos.json viewsCount (500–9999)
 * 2. Boosts ALL Firestore videos viewsCount (500–9999)
 * 
 * Frontend multiplies by 1000:
 *   500  → 500k
 *   1500 → 1.5M
 *   9999 → 9.9M
 */

const fs = require('fs');
const path = require('path');

function getRandomViews() {
  return Math.floor(Math.random() * 9500) + 500;
}

// ─── 1. Boost local JSON ────────────────────────────────────────────────────
const DB_PATH = path.join(__dirname, 'data', 'videos.json');
try {
  const raw = fs.readFileSync(DB_PATH, 'utf-8');
  const videos = JSON.parse(raw);

  const updatedVideos = videos.map((video) => {
    const newViews = getRandomViews();
    console.log(`📹 "${video.title}" → ${video.viewsCount} → ${newViews} (display: ~${(newViews).toLocaleString()}k)`);
    return { ...video, viewsCount: newViews };
  });

  fs.writeFileSync(DB_PATH, JSON.stringify(updatedVideos, null, 2), 'utf-8');
  console.log(`\n✅ Local JSON updated: ${updatedVideos.length} videos boosted.\n`);
} catch (err) {
  console.error('❌ Local JSON error:', err.message);
}

// ─── 2. Boost Firestore ─────────────────────────────────────────────────────
// Load Firebase Admin
let admin;
try {
  admin = require('firebase-admin');
} catch (e) {
  console.log('⚠️ firebase-admin not found, skipping Firestore boost.');
  process.exit(0);
}

// Load env
require('dotenv').config();

async function boostFirestore() {
  // Init if not already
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

  const batch = db.batch();
  let count = 0;

  snapshot.forEach((doc) => {
    const newViews = getRandomViews();
    console.log(`🔥 Firestore: "${doc.data().title}" → ${doc.data().viewsCount} → ${newViews} (~${newViews}k)`);
    batch.update(doc.ref, { viewsCount: newViews });
    count++;
  });

  await batch.commit();
  console.log(`\n✅ Firestore updated: ${count} videos boosted!`);
}

boostFirestore().catch(err => {
  console.error('❌ Firestore boost error:', err.message);
  process.exit(1);
});
