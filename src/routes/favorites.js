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
    const favsSnapshot = await db.collection('favorites').where('uid', '==', uid).get();
    
    if (favsSnapshot.empty) {
      return res.json({ status: 'success', data: [] });
    }

    // Resolve details for each favorite video concurrently
    const promises = favsSnapshot.docs.map(async (doc) => {
      const favData = doc.data();
      if (!favData.videoId) return null;
      const videoDoc = await db.collection('videos').doc(favData.videoId).get();
      if (videoDoc.exists && videoDoc.data().status !== 'hidden') {
        const vData = videoDoc.data();
        const host = req.get('host');
        const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
        vData.thumbnail = vData.thumbnail || buildThumbnailUrl(protocol, host, favData.videoId);
        return {
          savedAt: favData.savedAt,
          ...vData
        };
      }
      return null;
    });

    const resolvedFavorites = await Promise.all(promises);
    const favorites = resolvedFavorites.filter(item => item !== null);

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

module.exports = router;
