# WebP Image Upload Starter

A beginner-friendly starter project using React + Vite + Tailwind CSS and Node.js + Express + MongoDB.
Uploaded PNG, JPG/JPEG, or WebP images are validated, converted/optimized to WebP with Sharp, saved locally, and their metadata is stored in MongoDB.

## Requirements
- Node.js 18+ (a current LTS release is recommended)
- MongoDB running locally or a MongoDB connection string
- npm

## 1. Install dependencies

Open two terminals.

### Backend
```bash
cd backend
npm install
```

Copy `.env.example` to `.env` and set `MONGODB_URI` and `PORT`.

### Frontend
```bash
cd frontend
npm install
```

Copy `.env.example` to `.env` if needed. The default API URL is `http://localhost:5000`.

## 2. Start the app

### Terminal 1 — backend
```bash
cd backend
npm run dev
```

### Terminal 2 — frontend
```bash
cd frontend
npm run dev
```

Open the Vite URL shown in the terminal (normally http://localhost:5173).

## 3. Try an upload
Choose a PNG, JPG/JPEG, or WebP image up to 5 MB, then click **Upload & convert**.
The backend creates a `.webp` file in `backend/uploads/images/` and stores its metadata in MongoDB.

## API
- `POST /api/images/upload` — multipart/form-data with field name `image`
- `GET /api/images` — list saved image metadata
- `GET /uploads/images/<filename>.webp` — serve a converted image

## Important notes
- Multer receives the file in memory; Sharp performs the conversion.
- MongoDB stores metadata and the relative image URL, not the image binary.
- This starter stores files on the backend's local disk. Many cloud hosts use temporary filesystems. For production, configure persistent disk or your own object storage and backups.
- Restrict upload access with authentication/authorization before using this endpoint publicly.
- The example accepts JPEG, PNG, and WebP only. SVG and animated GIF are intentionally not enabled in this beginner starter.
- Do not commit `.env` files or secrets to Git.
