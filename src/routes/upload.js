const express = require('express');
const router = express.Router();
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const TeraboxUploader = require('terabox-upload-tool');

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, '../../data/uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Multer config for storing files locally temporarily
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    cb(null, `${Date.now()}-${file.originalname}`);
  }
});
const upload = multer({ storage });

// POST /api/upload/terabox
router.post('/terabox', upload.single('video'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ status: 'error', message: 'No video file provided.' });
  }

  const { ndus, targetFolder = '/' } = req.body;
  const filePath = req.file.path;

  if (!ndus) {
    fs.unlinkSync(filePath); // Cleanup
    return res.status(400).json({ status: 'error', message: 'Missing ndus cookie.' });
  }

  try {
    console.log(`[Upload] Starting TeraBox upload for file: ${req.file.originalname}`);
    
    // Initialize Terabox Uploader
    // Note: We use the default appId '250528'. jsToken is required by the tool,
    // though sometimes an empty jsToken works if the package handles it, or we may need to scrape it.
    // Assuming the tool handles missing jsToken gracefully or uses a default mechanism.
    const uploader = new TeraboxUploader({
      ndus: ndus,
      jsToken: req.body.jsToken || '', // We can pass it if we have it, else leave empty
      appId: "250528"
    });

    const result = await uploader.uploadFile(filePath, (loaded, total) => {
      // Future enhancement: emit progress via Socket.io or SSE
      // console.log(`Progress: ${Math.round((loaded / total) * 100)}%`);
    }, targetFolder);

    console.log('[Upload] TeraBox upload successful:', result);

    // Cleanup the local temp file after successful upload
    fs.unlinkSync(filePath);

    res.json({
      status: 'success',
      message: 'File successfully uploaded to TeraBox.',
      data: result
    });
  } catch (error) {
    console.error('[Upload] TeraBox upload failed:', error.message);
    
    // Cleanup local temp file on error
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    
    res.status(500).json({ 
      status: 'error', 
      message: 'Failed to upload to TeraBox.',
      error: error.message 
    });
  }
});

module.exports = router;
