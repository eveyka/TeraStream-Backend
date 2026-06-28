const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { buildThumbnailUrl } = require('../utils/terabox');

// 1. GET /api/history
// Get user watch history
router.get('/', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users do not have watch history.' });
  }

  try {
    // READ 1: all history records for this user
    const historySnapshot = await db.collection('history').where('uid', '==', uid).get();
    
    if (historySnapshot.empty) {
      return res.json({ status: 'success', data: [] });
    }

    const histDocs = historySnapshot.docs.map(doc => doc.data()).filter(d => !!d.videoId);

    if (histDocs.length === 0) {
      return res.json({ status: 'success', data: [] });
    }

    // READ 2: batch-fetch ALL video docs in a single Firestore call
    const videoRefs = histDocs.map(h => db.collection('videos').doc(h.videoId));
    const videoDocs = await db.getAll(...videoRefs);

    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';

    const historyItems = [];
    videoDocs.forEach((videoDoc, i) => {
      if (videoDoc.exists) {
        const vData = videoDoc.data();
        if (vData.status === 'hidden') return;
        vData.thumbnail = vData.thumbnail || buildThumbnailUrl(protocol, host, histDocs[i].videoId);
        historyItems.push({
          progress: histDocs[i].progress || 0,
          duration: histDocs[i].duration || 0,
          watchedAt: histDocs[i].watchedAt,
          ...vData
        });
      }
    });

    // Sort by watched date descending
    historyItems.sort((a, b) => {
      const dateA = a.watchedAt?._seconds || new Date(a.watchedAt).getTime();
      const dateB = b.watchedAt?._seconds || new Date(b.watchedAt).getTime();
      return dateB - dateA;
    });

    res.json({
      status: 'success',
      data: historyItems
    });
  } catch (error) {
    console.error('[History API] List error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});


// 2. POST /api/history/add
// Add history record or update playback progress
router.post('/add', checkAuth(true), async (req, res) => {
  const { videoId, progress, duration } = req.body;
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.json({ status: 'success', message: 'History not saved for guest user.' });
  }

  if (!videoId) {
    return res.status(400).json({ status: 'error', message: 'videoId is required.' });
  }

  try {
    const historyId = `${uid}_${videoId}`;
    const historyRef = db.collection('history').doc(historyId);

    await historyRef.set({
      id: historyId,
      uid,
      videoId,
      progress: progress || 0,
      duration: duration || 0,
      watchedAt: new Date()
    }, { merge: true });

    res.json({
      status: 'success',
      message: 'Watch history updated.'
    });
  } catch (error) {
    console.error('[History API] Add error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 3. DELETE /api/history/clear
// Clear all history for current user
router.delete('/clear', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest profiles have no history.' });
  }

  try {
    const snapshot = await db.collection('history').where('uid', '==', uid).get();
    
    if (!snapshot.empty) {
      // ⚡ OPTIMIZATION: Use WriteBatch instead of N individual deletes.
      // This sends all deletes in a single network round-trip to Firestore.
      const batch = db.batch();
      snapshot.docs.forEach(doc => batch.delete(doc.ref));
      await batch.commit();
    }

    res.json({
      status: 'success',
      message: 'Watch history cleared successfully.'
    });
  } catch (error) {
    console.error('[History API] Clear error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to clear watch history.' });
  }
});

// 4. DELETE /api/history/:videoId
// Remove a single video from watch history
router.delete('/:videoId', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;
  const { videoId } = req.params;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest profiles have no history.' });
  }

  try {
    const historyId = `${uid}_${videoId}`;
    await db.collection('history').doc(historyId).delete();
    res.json({
      status: 'success',
      message: 'Watch history item removed.'
    });
  } catch (error) {
    console.error('[History API] Remove item error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to remove watch history item.' });
  }
});

module.exports = router;
