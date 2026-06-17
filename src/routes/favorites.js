const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { buildThumbnailUrl } = require('../utils/terabox');

// 1. POST /api/favorites/add
// Add a video to user favorites
router.post('/add', checkAuth(true), async (req, res) => {
  const { videoId } = req.body;
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users cannot bookmark videos.' });
  }

  if (!videoId) {
    return res.status(400).json({ status: 'error', message: 'videoId is required.' });
  }

  try {
    // Check if video exists in cache, register it if metadata is provided
    const videoRef = db.collection('videos').doc(videoId);
    let videoDoc = await videoRef.get();
    
    if (!videoDoc.exists) {
      const { title, size, rawUrl, shortUrl, fs_id, thumbnail } = req.body;
      if (!rawUrl || !title) {
        return res.status(404).json({ status: 'error', message: 'Video cache record not found.' });
      }

      const host = req.get('host');
      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      const permanentThumbnailUrl = thumbnail || `${protocol}://${host}/api/video/thumbnail/${videoId}`;

      const videoCache = {
        id: videoId,
        shortUrl: shortUrl || "",
        rawUrl: rawUrl,
        fs_id: fs_id || "",
        title: title,
        size: size || "",
        thumbnail: permanentThumbnailUrl,
        parsedAt: new Date(),
        viewsCount: 0,
        downloadsCount: 0,
        likesCount: 0,
        isFeatured: false,
        isNew: true,
        addedBy: uid
      };
      await videoRef.set(videoCache);
      console.log(`[Favorites API] Registered video ${videoId} in Firestore during bookmarking.`);
      videoDoc = await videoRef.get();
    }

    const favId = `${uid}_${videoId}`;
    const favRef = db.collection('favorites').doc(favId);

    await favRef.set({
      id: favId,
      uid,
      videoId,
      savedAt: new Date()
    });

    // Increment likes count on video doc
    const currentLikes = videoDoc.data().likesCount || 0;
    await db.collection('videos').doc(videoId).update({ likesCount: currentLikes + 1 });

    res.json({
      status: 'success',
      message: 'Video added to favorites.'
    });
  } catch (error) {
    console.error('[Favorites API] Add error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 2. DELETE /api/favorites/remove
// Remove video from favorites
router.delete('/remove', checkAuth(true), async (req, res) => {
  const { videoId } = req.body;
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users cannot perform this action.' });
  }

  if (!videoId) {
    return res.status(400).json({ status: 'error', message: 'videoId is required.' });
  }

  try {
    const favId = `${uid}_${videoId}`;
    const favRef = db.collection('favorites').doc(favId);
    
    const favDoc = await favRef.get();
    if (!favDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Favorite bookmark not found.' });
    }

    await favRef.delete();

    // Decrement likes count on video doc
    const videoDoc = await db.collection('videos').doc(videoId).get();
    if (videoDoc.exists) {
      const currentLikes = videoDoc.data().likesCount || 0;
      await db.collection('videos').doc(videoId).update({ likesCount: Math.max(0, currentLikes - 1) });
    }

    res.json({
      status: 'success',
      message: 'Video removed from favorites.'
    });
  } catch (error) {
    console.error('[Favorites API] Remove error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 3. GET /api/favorites
// Get all favorites for the logged in user
router.get('/', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users do not have favorites.' });
  }

  try {
    // READ 1: Fetch all user favorite records
    const favsSnapshot = await db.collection('favorites').where('uid', '==', uid).get();
    
    if (favsSnapshot.empty) {
      return res.json({ status: 'success', data: [] });
    }

    const favDocs = favsSnapshot.docs.map(doc => doc.data()).filter(d => !!d.videoId);

    if (favDocs.length === 0) {
      return res.json({ status: 'success', data: [] });
    }

    // READ 2: Batch-fetch ALL video docs in a single Firestore call (not N separate calls)
    const videoRefs = favDocs.map(f => db.collection('videos').doc(f.videoId));
    const videoDocs = await db.getAll(...videoRefs);

    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';

    const favorites = [];
    videoDocs.forEach((videoDoc, i) => {
      if (videoDoc.exists) {
        const vData = videoDoc.data();
        if (vData.status === 'hidden') return;
        vData.thumbnail = vData.thumbnail || buildThumbnailUrl(protocol, host, favDocs[i].videoId);
        favorites.push({
          savedAt: favDocs[i].savedAt,
          ...vData
        });
      }
    });

    // Sort by save date descending
    favorites.sort((a, b) => {
      const dateA = a.savedAt?._seconds || new Date(a.savedAt).getTime();
      const dateB = b.savedAt?._seconds || new Date(b.savedAt).getTime();
      return dateB - dateA;
    });

    res.json({
      status: 'success',
      data: favorites
    });
  } catch (error) {
    console.error('[Favorites API] List error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 4. GET /api/favorites/ids
// Get only the video IDs of user's favorites (to save reads on list screens like ViralVideos)
router.get('/ids', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.json({ status: 'success', data: [] });
  }

  try {
    const favsSnapshot = await db.collection('favorites').where('uid', '==', uid).get();
    
    if (favsSnapshot.empty) {
      return res.json({ status: 'success', data: [] });
    }

    const videoIds = favsSnapshot.docs.map(doc => doc.data().videoId).filter(id => !!id);
    res.json({
      status: 'success',
      data: videoIds
    });
  } catch (error) {
    console.error('[Favorites API] Get IDs error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 5. GET /api/favorites/check/:videoId
// Check if a specific video is favorited by the user (only requires 1 read)
router.get('/check/:videoId', checkAuth(true), async (req, res) => {
  const { videoId } = req.params;
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.json({ status: 'success', isFavorited: false });
  }

  if (!videoId) {
    return res.status(400).json({ status: 'error', message: 'videoId is required.' });
  }

  try {
    const favId = `${uid}_${videoId}`;
    const favDoc = await db.collection('favorites').doc(favId).get();
    
    res.json({
      status: 'success',
      isFavorited: favDoc.exists
    });
  } catch (error) {
    console.error('[Favorites API] Check error:', error.message);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

module.exports = router;
