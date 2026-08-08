# ⚡ File Sharing — Backend API & Real-Time Socket Server

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-v18%2B-green?style=for-the-badge&logo=nodedotjs" alt="Node.js" />
  <img src="https://img.shields.io/badge/Framework-Express.js-black?style=for-the-badge&logo=express" alt="Express" />
  <img src="https://img.shields.io/badge/WebSockets-Socket.io-violet?style=for-the-badge&logo=socketdotio" alt="Socket.io" />
  <img src="https://img.shields.io/badge/Storage-AWS%20S3%20SDK%20v3-orange?style=for-the-badge&logo=amazons3" alt="AWS S3" />
</p>

The backend engine for **File Sharing** — a lightweight, high-performance Node.js & Express server equipped with **Socket.io** for real-time peer handshakes and **AWS S3 Presigned URLs** for direct 10GB multipart uploads.

---

## ✨ Features & Capabilities

- ☁️ **AWS S3 Direct Presigned Uploads**: Generates secure presigned S3 URLs for individual 20MB chunks so client browsers stream directly to S3 without overwhelming Node.js RAM.
- 🤝 **Socket.io Real-Time Peer Approval**: Bi-directional event layer connecting uploaders and receivers for instant approval/decline notifications.
- 🔑 **5-Digit Room Code Generator**: Collision-free numeric code allocation for convenient, low-friction room joining.
- ⏳ **Automated In-Memory TTL Expiration**: Starts `setTimeout` handles per room upon completion. Automatically deletes files from S3/local disk and purges room state when timers expire.
- 🔄 **Local Storage Fallback Mode**: Automatically operates in local disk mode (`backend/uploads/`) if AWS credentials are not set in `.env`.

---

## 📁 Directory Structure

```
backend/
├── .env                  # Environment variables & AWS credentials
├── .gitignore            # Excluded files (node_modules, uploads, .env)
├── package.json          # Dependency definitions & scripts
├── server.js             # HTTP server, Express config & Socket.io listeners
├── routes/
│   └── uploadRoutes.js   # REST API routes for uploads & rooms
└── services/
    ├── roomManager.js    # In-memory room Map, code generation & TTL timers
    └── s3Service.js      # S3 presigned URL client & local disk driver
```

---

## ⚙️ Environment Configuration (`.env`)

Create a `.env` file inside the `backend/` directory:

```env
# Server Port & CORS Origin
PORT=5005
CLIENT_URL=http://localhost:5173

# Storage Mode: 's3' or 'local'
STORAGE_MODE=s3

# AWS S3 Configuration (Required if STORAGE_MODE=s3)
AWS_REGION=ap-south-1
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...
AWS_S3_BUCKET_NAME=file-sharing-177
```

---

## 🔌 REST API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/upload/initiate` | Initiates multipart upload session & creates a 5-digit room. |
| `POST` | `/api/upload/presigned-part` | Returns S3 presigned URL for uploading chunk `partNumber`. |
| `PUT` | `/api/upload/local-part` | Handles local chunk uploads when `STORAGE_MODE=local`. |
| `POST` | `/api/upload/complete` | Assembles uploaded parts & starts expiration countdown. |
| `GET` | `/api/upload/room/:code` | Fetches metadata (uploader, filename, size, expiresAt) for room code. |
| `POST` | `/api/upload/approve` | Generates a 1-hour presigned GET download URL for recipient. |
| `GET` | `/api/upload/download/:fileKey` | Downloads file from disk when running in `local` mode. |

---

## 📡 Real-Time Socket.io Events

```
Client (Sender)                         Server                         Client (Receiver)
     │                                     │                                   │
     ├─── join-as-uploader ───────────────►│                                   │
     │    ({ code })                       │                                   │
     │                                     │◄─── receiver-request-download ────┤
     │                                     │    ({ code, receiverName })       │
     │◄── receiver-joined ─────────────────┤                                   │
     │    ({ receiverName, code, ... })    │                                   │
     │                                     │                                   │
     ├─── approve-download ───────────────►│                                   │
     │    ({ code })                       │                                   │
     │                                     ├──── download-approved ───────────►│
     │                                     │    ({ downloadUrl })              │
```

- **`join-as-uploader`**: Sender joins room channel.
- **`receiver-request-download`**: Receiver enters 5-digit code; notifies sender.
- **`approve-download`**: Sender approves access; server dispatches S3 presigned GET URL to receiver.
- **`reject-download`**: Sender declines access; server notifies receiver.
- **`room-expired`**: Emitted to all clients when room TTL countdown ends.

---

## 🚀 Getting Started

### 1. Install Dependencies
```bash
cd backend
npm install
```

### 2. Run Development Server (with Auto-Reload)
```bash
npm run dev
```

### 3. Production Start (PM2)
```bash
npm install -g pm2
pm2 start server.js --name "filesharing-backend"
```
