import 'dotenv/config';
import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import uploadRoutes from './routes/uploadRoutes.js';
import { roomManager } from './services/roomManager.js';
import { getDownloadUrl } from './services/s3Service.js';


const app = express();
const server = http.createServer(app);

const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';

const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
  },
});

app.set('io', io);

app.use(cors());
app.use(express.json());

// API Routes
app.use('/api/upload', uploadRoutes);

// Socket.io Real-Time Handshake Logic
io.on('connection', (socket) => {
  console.log(`[Socket Connected] ID: ${socket.id}`);

  // Sender joins room
  socket.on('join-as-uploader', ({ code }) => {
    socket.join(code);
    roomManager.setUploaderSocket(code, socket.id);
    console.log(`[Socket] Uploader joined room ${code}`);
  });

  // Receiver enters code and receiver name
  socket.on('receiver-request-download', ({ code, receiverName }) => {
    const room = roomManager.getRoom(code);
    if (!room) {
      return socket.emit('room-error', { message: 'Invalid or expired 5-digit room code.' });
    }

    socket.join(code);
    roomManager.setReceiver(code, receiverName, socket.id);

    console.log(`[Socket] Receiver '${receiverName}' requested download in room ${code}`);

    // Notify Uploader in real-time
    io.to(code).emit('receiver-joined', {
      receiverName,
      code,
      fileName: room.fileName,
      fileSize: room.fileSize,
      fileType: room.fileType,
      uploaderName: room.uploaderName,
    });
  });

  // Uploader Approves Download
  socket.on('approve-download', async ({ code }) => {
    const room = roomManager.getRoom(code);
    if (!room) {
      return socket.emit('room-error', { message: 'Room no longer exists or expired.' });
    }

    try {
      const fileList = room.files || [{ storageKey: room.storageKey, fileName: room.fileName, fileSize: room.fileSize, fileType: room.fileType }];
      const downloadUrls = [];

      for (const file of fileList) {
        const url = await getDownloadUrl({
          key: file.storageKey,
          originalName: file.fileName,
        });
        downloadUrls.push({
          id: file.id,
          fileName: file.fileName,
          fileSize: file.fileSize,
          fileType: file.fileType,
          downloadUrl: url,
        });
      }

      console.log(`[Socket] Uploader approved download for room ${code} (${downloadUrls.length} files)`);

      // Broadcast download approval to receiver in room
      io.to(code).emit('download-approved', {
        code,
        downloadUrls,
        downloadUrl: downloadUrls[0]?.downloadUrl,
        files: room.files,
        fileName: room.fileName,
        fileSize: room.fileSize,
        fileType: room.fileType,
      });
    } catch (err) {
      console.error('[Socket Approve Error]:', err);
      socket.emit('room-error', { message: 'Failed to generate download URL.' });
    }
  });

  // Uploader Rejects Download
  socket.on('reject-download', ({ code }) => {
    console.log(`[Socket] Uploader rejected download for room ${code}`);
    io.to(code).emit('download-rejected', {
      message: 'The uploader declined your download request.',
    });
  });

  socket.on('disconnect', () => {
    console.log(`[Socket Disconnected] ID: ${socket.id}`);
  });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🚀 Expiring File Share Server running on port ${PORT}`);
  console.log(`📡 Client URL Allowed: ${CLIENT_URL}`);
  console.log(`====================================================`);
});
