const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');
const { buildThumbnailUrl } = require('../utils/terabox');

// 1. POST /api/playlist/create
// Create a new playlist
router.post('/create', checkAuth(true), async (req, res) => {
  const { name, description } = req.body;
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users cannot create playlists.' });
  }

  if (!name || !name.trim()) {
    return res.status(400).json({ status: 'error', message: 'Playlist name is required.' });
  }

  try {
    const playlistId = `pl_${Date.now()}`;
    const playlist = {
      id: playlistId,
      uid,
      name: name.trim(),
      description: description ? description.trim() : '',
      videoIds: [],
      createdAt: new Date(),
      updatedAt: new Date()
    };

    await db.collection('playlists').doc(playlistId).set(playlist);

    res.status(201).json({
      status: 'success',
      message: 'Playlist created successfully.',
      data: playlist
    });
  } catch (error) {
    console.error('[Playlist API] Create error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to create playlist.' });
  }
});

// 2. PUT /api/playlist/update
// Update playlist (name, description, or list of videoIds)
router.put('/update', checkAuth(true), async (req, res) => {
  const { playlistId, name, description, videoIds } = req.body;
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users cannot update playlists.' });
  }

  if (!playlistId) {
    return res.status(400).json({ status: 'error', message: 'playlistId is required.' });
  }

  try {
    const plRef = db.collection('playlists').doc(playlistId);
    const plDoc = await plRef.get();

    if (!plDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Playlist not found.' });
    }

    if (plDoc.data().uid !== uid) {
      return res.status(403).json({ status: 'error', message: 'Unauthorized access to playlist.' });
    }

    const updates = { updatedAt: new Date() };
    if (name && name.trim()) updates.name = name.trim();
    if (description !== undefined) updates.description = description.trim();
    if (videoIds && Array.isArray(videoIds)) updates.videoIds = videoIds;

    await plRef.update(updates);

    res.json({
      status: 'success',
      message: 'Playlist updated successfully.',
      data: {
        ...plDoc.data(),
        ...updates
      }
    });
  } catch (error) {
    console.error('[Playlist API] Update error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to update playlist.' });
  }
});

// 3. DELETE /api/playlist/delete
// Delete playlist
router.delete('/delete', checkAuth(true), async (req, res) => {
  const { playlistId } = req.body;
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users cannot delete playlists.' });
  }

  if (!playlistId) {
    return res.status(400).json({ status: 'error', message: 'playlistId is required.' });
  }

  try {
    const plRef = db.collection('playlists').doc(playlistId);
    const plDoc = await plRef.get();

    if (!plDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Playlist not found.' });
    }

    if (plDoc.data().uid !== uid) {
      return res.status(403).json({ status: 'error', message: 'Unauthorized access to playlist.' });
    }

    await plRef.delete();

    res.json({
      status: 'success',
      message: 'Playlist deleted successfully.'
    });
  } catch (error) {
    console.error('[Playlist API] Delete error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to delete playlist.' });
  }
});

// 4. GET /api/playlist/list
// Get all playlists of logged in user
router.get('/list', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;

  if (uid === 'guest') {
    return res.status(403).json({ status: 'error', message: 'Guest users do not have playlists.' });
  }

  try {
    const snapshot = await db.collection('playlists').where('uid', '==', uid).get();
    
    const playlists = [];
    snapshot.forEach(doc => {
      playlists.push(doc.data());
    });

    // Sort by updated time descending
    playlists.sort((a, b) => {
      const dateA = a.updatedAt?._seconds || new Date(a.updatedAt).getTime();
      const dateB = b.updatedAt?._seconds || new Date(b.updatedAt).getTime();
      return dateB - dateA;
    });

    res.json({
      status: 'success',
      data: playlists
    });
  } catch (error) {
    console.error('[Playlist API] List error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to retrieve playlists.' });
  }
});

// 5. GET /api/playlist/:id
// Get details of a single playlist with resolved videos
router.get('/:id', checkAuth(true), async (req, res) => {
  const playlistId = req.params.id;
  const uid = req.user.uid;

  try {
    const plDoc = await db.collection('playlists').doc(playlistId).get();
    
    if (!plDoc.exists) {
      return res.status(404).json({ status: 'error', message: 'Playlist not found.' });
    }

    const playlist = plDoc.data();
    if (playlist.uid !== uid) {
      return res.status(403).json({ status: 'error', message: 'Unauthorized access to playlist.' });
    }

    // Resolve details for each video in the playlist in a batch fetch to minimize Firestore reads
    const resolvedVideos = [];
    if (playlist.videoIds && playlist.videoIds.length > 0) {
      const videoRefs = playlist.videoIds.map(id => db.collection('videos').doc(id));
      const videoDocs = await db.getAll(...videoRefs);
      
      const host = req.get('host');
      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';

      videoDocs.forEach((videoDoc, i) => {
        if (videoDoc.exists) {
          const vData = videoDoc.data();
          if (vData.status !== 'hidden') {
            vData.thumbnail = vData.thumbnail || buildThumbnailUrl(protocol, host, playlist.videoIds[i]);
            resolvedVideos.push(vData);
          }
        }
      });
    }

    res.json({
      status: 'success',
      data: {
        ...playlist,
        videos: resolvedVideos
      }
    });
  } catch (error) {
    console.error('[Playlist API] Detail error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to retrieve playlist details.' });
  }
});

module.exports = router;
