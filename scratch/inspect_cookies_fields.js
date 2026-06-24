const { db } = require('../src/config/firebase');

async function run() {
  try {
    const snapshot = await db.collection('cookies').get();
    snapshot.forEach(doc => {
      console.log(JSON.stringify({ id: doc.id, ...doc.data() }, null, 2));
    });
  } catch (err) {
    console.error(err);
  }
}
run();
