import "dotenv/config";
import express from "express";
import http from "http";
import { Server } from "socket.io";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "path";
import { fileURLToPath } from "url";
import uploadRoutes from "./routes/uploadRoutes.js";
import { roomManager } from "./services/roomManager.js";
import { getDownloadUrl } from "./services/s3Service.js";

const app = express();
const server = http.createServer(app);

const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:5173";

const allowedOrigins = [
  CLIENT_URL,
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (e.g. mobile apps, curl) or allowed origins
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(null, true); // Permissive in dev if needed, or pass error in strict mode
    }
  },
  methods: ["GET", "POST", "PUT", "DELETE"],
  credentials: true,
};

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST", "PUT", "DELETE"],
    credentials: true,
  },
});

app.set("io", io);

// Global Security Middleware
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
app.use(cors(corsOptions));
app.use(express.json({ limit: "10mb" }));

// Global Rate Limiter for general API traffic
const globalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // Limit each IP to 300 requests per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests from this IP, please try again later." },
});

app.use("/api/", globalApiLimiter);

// API Routes
app.use("/api/upload", uploadRoutes);

// Socket.io Real-Time Handshake Logic
io.on("connection", (socket) => {
  console.log(`[Socket Connected] ID: ${socket.id}`);

  // Sender joins room
  socket.on("join-as-uploader", ({ code }) => {
    socket.join(code);
    roomManager.setUploaderSocket(code, socket.id);
    console.log(`[Socket] Uploader joined room ${code}`);

    const room = roomManager.getRoom(code);
    if (room && Array.isArray(room.receivers)) {
      socket.emit("receivers-updated", { receivers: room.receivers });
      if (room.receivers.length > 0) {
        socket.emit("receiver-joined", {
          receiverName: room.receivers[room.receivers.length - 1].receiverName,
          code,
          receivers: room.receivers,
          fileName: room.fileName,
          fileSize: room.fileSize,
          fileType: room.fileType,
          uploaderName: room.uploaderName,
        });
      }
    }
  });

  // Receiver enters code and receiver name
  socket.on("receiver-request-download", ({ code, receiverName }) => {
    const room = roomManager.getRoom(code);
    if (!room) {
      return socket.emit("room-error", {
        message: "Invalid or expired 5-digit room code.",
      });
    }

    socket.join(code);
    const receivers = roomManager.setReceiver(code, receiverName, socket.id);

    console.log(
      `[Socket] Receiver '${receiverName}' requested download in room ${code}`,
    );

    // Notify Uploader in real-time with full receivers array
    io.to(code).emit("receivers-updated", { receivers });
    io.to(code).emit("receiver-joined", {
      receiverName,
      code,
      receivers,
      fileName: room.fileName,
      fileSize: room.fileSize,
      fileType: room.fileType,
      uploaderName: room.uploaderName,
    });
  });

  // Uploader Approves Download (can target specific receiverId or receiverName)
  socket.on("approve-download", async ({ code, receiverId, receiverName }) => {
    const room = roomManager.getRoom(code);
    if (!room) {
      return socket.emit("room-error", {
        message: "Room no longer exists or expired.",
      });
    }

    try {
      const fileList = room.files || [
        {
          storageKey: room.storageKey,
          fileName: room.fileName,
          fileSize: room.fileSize,
          fileType: room.fileType,
        },
      ];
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

      const { updatedReceiver, receivers } =
        roomManager.setReceiverApprovalState(
          code,
          receiverId,
          "approved",
          downloadUrls,
          receiverName,
        );
      const targetName = updatedReceiver?.receiverName || receiverName;
      console.log(
        `[Socket] Uploader approved download for room ${code} (Receiver: ${targetName || "All"})`,
      );

      // Broadcast download approval to target receiver or room
      const payload = {
        code,
        downloadUrls,
        downloadUrl: downloadUrls[0]?.downloadUrl,
        files: room.files,
        fileName: room.fileName,
        fileSize: room.fileSize,
        fileType: room.fileType,
        receiverName: targetName,
      };

      if (updatedReceiver?.socketId) {
        io.to(updatedReceiver.socketId).emit("download-approved", payload);
      } else {
        io.to(code).emit("download-approved", payload);
      }
      io.to(code).emit("receivers-updated", { receivers });
    } catch (err) {
      console.error("[Socket Approve Error]:", err);
      socket.emit("room-error", {
        message: "Failed to generate download URL.",
      });
    }
  });

  // Uploader Rejects Download (can target specific receiverId or receiverName)
  socket.on("reject-download", ({ code, receiverId, receiverName }) => {
    console.log(
      `[Socket] Uploader rejected download for room ${code} (Receiver: ${receiverName || receiverId})`,
    );
    const { updatedReceiver, receivers } = roomManager.setReceiverApprovalState(
      code,
      receiverId,
      "rejected",
      null,
      receiverName,
    );
    const targetName = updatedReceiver?.receiverName || receiverName;

    const payload = {
      message: "The uploader declined your download request.",
      receiverName: targetName,
    };

    if (updatedReceiver?.socketId) {
      io.to(updatedReceiver.socketId).emit("download-rejected", payload);
    } else {
      io.to(code).emit("download-rejected", payload);
    }
    io.to(code).emit("receivers-updated", { receivers });
  });

  // Uploader Closes Room Manually
  socket.on("close-room", async ({ code }) => {
    console.log(`[Socket] Uploader manually closed room ${code}`);
    await roomManager.destroyRoom(code, "closed_by_uploader", io);
  });

  socket.on("disconnect", () => {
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
