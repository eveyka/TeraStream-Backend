# TeraStream - Modern TeraBox Video Streamer & Downloader SaaS

TeraStream is a premium, production-level Web SaaS application that allows users to paste a public TeraBox share link and instantly stream or download the video without installing any TeraBox application.

---

## ⚡ Tech Stack & Architecture

- **Frontend**: React.js (Vite Scaffolding), React Router, Axios Client, Tailwind CSS (Design System), Firebase Client SDK (Authentication, Auth states).
- **Backend**: Node.js, Express.js REST API, Helmet security shields, Morgan logging, Express Rate Limiters.
- **Database**: Cloud Firestore (Real-time collections storage) with active fallback to a workspace file-based database for offline running.
- **Proxy Stream Gateway**: The Express backend proxies the TeraBox CDN streams directly to the frontend player, bypassing CORS blocks and fully supporting HTTP Range requests (`206 Partial Content`) for seek and buffering.

---

## 📂 Project Directory Layout

```
Tarabox Video Plyer/
├── backend/
│   ├── data/                 # File-based DB JSON files (Local fallbacks)
│   ├── src/
│   │   ├── config/           # Firebase Admin & DB configuration wrapper
│   │   ├── middleware/       # Token authorization checks and rate limiters
│   │   ├── routes/           # Auth, Video parser, Playlists, Admin endpoints
│   │   ├── utils/            # TeraBox page scraper & manual redirect handler
│   │   └── index.js          # Express app entry point
│   ├── package.json          # Dependencies config
│   └── .env                  # Port, environment variables, ndus keys
├── frontend/
│   ├── src/
│   │   ├── components/       # Glassmorphic Navbar, Footer, custom VideoPlayer
│   │   ├── context/          # Auth Context & Theme Toggle Context
│   │   ├── pages/            # Splash, Landing, Dashboard, Profile, Settings, Admin
│   │   ├── routes/           # AppRoutes with layout guards
│   │   └── index.css         # Styling system & animations declarations
│   ├── package.json          # Packages config
│   ├── vite.config.js        # Vite configs
│   └── tailwind.config.js    # Tailwind configurations
├── firestore.rules           # DB security rules rules
└── README.md                 # Production deployment manuals
```

---

## 🚀 Local Quickstart Guide

Ensure you have Node.js (>=18) installed.

### 1. Configure Backend environment
Navigate to `/backend` folder and create a `.env` file (copied from `.env.example`):
```bash
PORT=5000
NODE_ENV=development

# Paste a valid browser TeraBox cookie 'ndus' to serve as a system fallback for guest streams
TERABOX_NDUS_COOKIE=your_default_ndus_value
```

### 2. Start the Backend Server
From the project root directory, run:
```bash
cd backend
npm install
npm run dev
```
The Express REST API server will bootstrap on `http://localhost:5000`. If Firebase variables are not set in `.env`, it automatically initializes a **Local JSON File Database** inside `backend/data/` to handle registrations, watch logs, and playlist updates instantly.

### 3. Start the Frontend client
Open a new terminal window, navigate to the frontend folder, and boot Vite dev client:
```bash
cd frontend
npm install
npm run dev
```
The premium UI dashboard will bootstrap on `http://localhost:5173`. Open it to parse and play.

---

## 🛠️ Production Deployment Manual

### A. Frontend Deployment (Cloudflare Pages)
1. Commit the `frontend/` directory to a GitHub repository.
2. Sign in to your Cloudflare Dashboard and go to **Workers & Pages > Create Application > Pages > Connect to Git**.
3. Select the repository and configure build options:
   - **Framework Preset**: `Vite`
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
   - **Root directory**: `/frontend`
4. Set Environment Variables in Cloudflare Pages dashboard:
   - `VITE_API_BASE_URL`: The URL of your deployed backend (e.g. `https://api.yourdomain.com/api`).
   - (Optional) `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_PROJECT_ID` etc., if using real client Firebase.
5. Click **Save and Deploy**.

### B. Backend Deployment (VPS with PM2)
1. SSH into your VPS (Ubuntu/Debian) and install Node.js and PM2:
   ```bash
   sudo apt update
   sudo apt install nodejs npm -y
   sudo npm install pm2 -g
   ```
2. Git clone the project to the server, navigate to `/backend` and create your production `.env` filling in your credentials.
3. Start the app process using PM2:
   ```bash
   pm2 start src/index.js --name "terastream-api"
   pm2 save
   pm2 startup
   ```
4. Set up an Nginx reverse proxy pointing to `http://localhost:5000` with SSL certificates (using Certbot/Let's Encrypt).

---

## 🔒 Firebase Security Rules

Make sure to publish the provided `firestore.rules` configuration to your Firebase console under the Firestore Rules tab to secure user data directories in production.
