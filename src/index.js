const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const videoRoutes = require('./routes/video');
const favoriteRoutes = require('./routes/favorites');
const playlistRoutes = require('./routes/playlist');
const historyRoutes = require('./routes/history');
const notificationRoutes = require('./routes/notifications');
const supportRoutes = require('./routes/support');
const adminRoutes = require('./routes/admin');
const developerRoutes = require('./routes/developer');

const app = express();
const PORT = process.env.PORT || 5000;

// Trust reverse proxy headers (e.g. Vercel, Cloudflare, Nginx)
app.set('trust proxy', true);

// MORGAN LOGGER
app.use(morgan('dev'));

// CORS SETUP (Allow requests from any origin dynamically to support credentials and range requests)
app.use(cors({
  origin: (origin, callback) => {
    // Dynamically echo the origin back to support credentials: true
    callback(null, true);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Range', 'range', 'Authorization', 'X-Terabox-Cookie', 'x-terabox-cookie'],
  exposedHeaders: ['Content-Range', 'Range', 'range', 'Accept-Ranges', 'Content-Length']
}));

// Global Cache-Control Middleware to prevent browser and CDN caching of private JSON API responses
app.use((req, res, next) => {
  // If it's a GET request to an API endpoint (excluding streaming routes which set their own cache policies)
  if (req.method === 'GET' && req.path.startsWith('/api/') && !req.path.includes('/stream') && !req.path.includes('/hls')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// HELMET SECURITY
// Custom configuration to allow media playback and remote image thumbnails
app.use(helmet({
  crossOriginResourcePolicy: false,
  crossOriginOpenerPolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      mediaSrc: ["*"],
      imgSrc: ["*", "data:"]
    }
  }
}));

// JSON & URLENCODED PARSERS
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// RATE LIMITER
// A global general rate limiter to prevent DDoS, excluding high-bandwidth video stream chunks!
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // Limit each IP to 1000 requests per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: 'error', message: 'Too many requests. Please try again later.' }
});

const strictLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 30, // Limit link parsing or logins to 30 requests per minute
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: 'error', message: 'Too many requests. Please slow down.' }
});

// Apply strict rate-limiting to heavy parsing/auth endpoints
app.use('/api/video/parse', strictLimiter);
app.use('/api/auth/login', strictLimiter);
app.use('/api/auth/register', strictLimiter);

// Mount API Routes
app.use('/api/auth', generalLimiter, authRoutes);
app.use('/api/users', generalLimiter, userRoutes);
app.use('/api/video', videoRoutes); // Exclude video route from global rate limits to protect video stream range requests
app.use('/api/favorites', generalLimiter, favoriteRoutes);
app.use('/api/playlist', generalLimiter, playlistRoutes);
app.use('/api/history', generalLimiter, historyRoutes);
app.use('/api/notifications', generalLimiter, notificationRoutes);
app.use('/api/support', generalLimiter, supportRoutes);
app.use('/api/admin', generalLimiter, adminRoutes);
app.use('/api/developer', developerRoutes);

// Root path diagnostic route
app.get('/', (req, res) => {
  res.json({
    status: 'success',
    name: 'TeraStream API Server',
    version: '1.0.0',
    timestamp: new Date()
  });
});

// Global Error Handler Middleware
app.use((err, req, res, next) => {
  console.error('[Global Error]', err.stack);
  res.status(err.status || 500).json({
    status: 'error',
    message: err.message || 'Internal Server Error'
  });
});

// Initialize Express Listening (only locally, Vercel wraps the app instance directly)
if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`========================================`);
    console.log(` TeraStream REST API Server Initialized `);
    console.log(` Running on: http://localhost:${PORT}     `);
    console.log(` Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`========================================`);
  });
}

module.exports = app;
