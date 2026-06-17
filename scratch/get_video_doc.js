const { db } = require('../src/config/firebase');

async function run() {
  const id = '2207d0cb35ce320234b278a2f5cf40c6';
  console.log("Fetching video document with ID:", id);
  const doc = await db.collection('videos').doc(id).get();
  if (!doc.exists) {
    console.log("Document not found!");
    return;
  }
  console.log("Video Document Data:", JSON.stringify(doc.data(), null, 2));
}

run().catch(console.error);
