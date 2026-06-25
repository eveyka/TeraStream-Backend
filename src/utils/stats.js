const { db, admin } = require('../config/firebase');

/**
 * Increment a global stat counter in the Firestore settings/stats document
 * @param {string} statName - The name of the field to increment (e.g. 'totalUsers', 'totalStreams', 'totalDownloads', 'totalRevenue')
 * @param {number} value - The numeric value to increment by (can be negative to decrement)
 */
async function incrementStat(statName, value = 1) {
  try {
    const statsRef = db.collection('settings').doc('stats');
    await statsRef.update({
      [statName]: admin.firestore.FieldValue.increment(value)
    });
  } catch (err) {
    // If stats document doesn't exist, initialize and create it
    try {
      const statsRef = db.collection('settings').doc('stats');
      await statsRef.set({
        totalUsers: 0,
        totalStreams: 0,
        totalDownloads: 0,
        totalRevenue: 0,
        [statName]: value
      }, { merge: true });
    } catch (setErr) {
      console.error('[Stats Helper] Error writing stats doc:', setErr.message);
    }
  }
}

module.exports = {
  incrementStat
};
