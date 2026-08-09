import { deleteStoredObject } from './s3Service.js';

class RoomManager {
  constructor() {
    this.rooms = new Map(); // code -> room Object
    this.timers = new Map(); // code -> setTimeout handle
  }

  /**
   * Generates a unique 5-digit room code (00000 - 99999)
   */
  generate5DigitCode() {
    let code;
    let attempts = 0;
    do {
      code = Math.floor(10000 + Math.random() * 90000).toString();
      attempts++;
    } while (this.rooms.has(code) && attempts < 1000);

    return code;
  }

  /**
   * Creates a room session (supports single or multiple files)
   */
  createRoom({ uploaderName, files, fileName, fileSize, fileType, ttlMinutes, uploadId, storageKey }) {
    const code = this.generate5DigitCode();
    const now = Date.now();
    const ttlMs = Math.max(1, Math.min(120, parseFloat(ttlMinutes) || 1.5)) * 60 * 1000;
    const expiresAt = now + ttlMs;

    // Normalize to array of file objects
    let fileList = [];
    if (Array.isArray(files) && files.length > 0) {
      fileList = files.map((f, idx) => ({
        id: f.id || `file_${idx}_${Date.now()}`,
        fileName: f.fileName,
        fileSize: f.fileSize,
        fileType: f.fileType || 'application/octet-stream',
        uploadId: f.uploadId,
        storageKey: f.storageKey,
      }));
    } else if (fileName) {
      fileList = [{
        id: `file_0_${Date.now()}`,
        fileName,
        fileSize,
        fileType: fileType || 'application/octet-stream',
        uploadId,
        storageKey,
      }];
    }

    const totalFileSize = fileList.reduce((sum, f) => sum + (f.fileSize || 0), 0);
    const primaryFile = fileList[0] || {};

    const room = {
      code,
      uploaderName,
      files: fileList,
      totalFileSize,
      // Backward compatibility fields for single-file UI
      fileName: primaryFile.fileName || '',
      fileSize: primaryFile.fileSize || 0,
      fileType: primaryFile.fileType || 'application/octet-stream',
      uploadId: primaryFile.uploadId || null,
      storageKey: primaryFile.storageKey || null,
      ttlMinutes,
      createdAt: now,
      expiresAt,
      status: 'uploading',
      uploaderSocketId: null,
      receivers: [], // Array<{ id, socketId, receiverName, requestedAt, approvalState, downloadUrls }>
    };

    this.rooms.set(code, room);
    return room;
  }

  /**
   * Get room details by 5-digit code
   */
  getRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return null;
    if (Date.now() > room.expiresAt) {
      this.destroyRoom(code, 'expired');
      return null;
    }
    return room;
  }

  /**
   * Mark room file upload as complete & start expiration timer
   */
  markUploadComplete(code, io) {
    const room = this.rooms.get(code);
    if (!room) return null;

    room.status = 'ready';

    // Start Expiration Timer
    const timeRemainingMs = Math.max(0, room.expiresAt - Date.now());
    
    if (this.timers.has(code)) {
      clearTimeout(this.timers.get(code));
    }

    const timer = setTimeout(() => {
      this.destroyRoom(code, 'expired', io);
    }, timeRemainingMs);

    this.timers.set(code, timer);

    console.log(`[Room ${code}] Upload completed for ${room.files?.length || 1} file(s). Room will expire in ${Math.round(timeRemainingMs / 1000)} seconds.`);
    return room;
  }

  /**
   * Associate uploader socket ID with room
   */
  setUploaderSocket(code, socketId) {
    const room = this.rooms.get(code);
    if (room) {
      room.uploaderSocketId = socketId;
    }
  }

  /**
   * Add or update a receiver in the room's receivers array
   */
  setReceiver(code, receiverName, socketId) {
    const room = this.rooms.get(code);
    if (!room) return [];

    if (!Array.isArray(room.receivers)) {
      room.receivers = [];
    }

    const cleanName = String(receiverName || '').trim();
    const existingIdx = room.receivers.findIndex(
      (r) => (socketId && r.socketId === socketId) || (cleanName && r.receiverName.toLowerCase() === cleanName.toLowerCase())
    );

    const now = Date.now();
    let updatedReceiver;

    if (existingIdx >= 0) {
      room.receivers[existingIdx] = {
        ...room.receivers[existingIdx],
        socketId: socketId || room.receivers[existingIdx].socketId,
        receiverName: cleanName || room.receivers[existingIdx].receiverName,
        requestedAt: now,
        approvalState: 'pending', // Reset approval state so sender gets new request prompt
        downloadUrls: null,
      };
      updatedReceiver = room.receivers[existingIdx];
    } else {
      updatedReceiver = {
        id: socketId || `rec_${now}_${Math.floor(Math.random() * 1000)}`,
        socketId,
        receiverName: cleanName,
        requestedAt: now,
        approvalState: 'pending',
        downloadUrls: null,
      };
      room.receivers.push(updatedReceiver);
    }

    return room.receivers;
  }

  /**
   * Set approval state ('approved' | 'rejected') and optional downloadUrls for a specific receiver
   */
  setReceiverApprovalState(code, receiverId, approvalState, downloadUrls = null, receiverName = null) {
    const room = this.rooms.get(code);
    if (!room || !Array.isArray(room.receivers)) return { updatedReceiver: null, receivers: [] };

    let targetReceiver = null;
    const cleanTargetName = String(receiverName || receiverId || '').trim().toLowerCase();

    room.receivers = room.receivers.map((rec) => {
      const matchById = receiverId && (rec.id === receiverId || rec.socketId === receiverId);
      const matchByName = cleanTargetName && rec.receiverName.toLowerCase() === cleanTargetName;

      if (matchById || matchByName) {
        targetReceiver = {
          ...rec,
          approvalState,
          downloadUrls: downloadUrls || rec.downloadUrls,
        };
        return targetReceiver;
      }
      return rec;
    });

    return { updatedReceiver: targetReceiver, receivers: room.receivers };
  }

  /**
   * Destroys room, cleans up file storage for all files, and notifies sockets
   */
  async destroyRoom(code, reason = 'expired', io = null) {
    const room = this.rooms.get(code);
    if (!room) return;

    console.log(`[Room ${code}] Destroying room (${room.files?.length || 1} files). Reason: ${reason}`);

    // Clear expiration timer
    if (this.timers.has(code)) {
      clearTimeout(this.timers.get(code));
      this.timers.delete(code);
    }

    // Delete stored files from S3 or Local disk
    if (Array.isArray(room.files) && room.files.length > 0) {
      for (const file of room.files) {
        if (file.storageKey) {
          await deleteStoredObject(file.storageKey);
        }
      }
    } else if (room.storageKey) {
      await deleteStoredObject(room.storageKey);
    }

    // Notify connected sockets in the room
    if (io) {
      io.to(code).emit('room-expired', { code, reason });
    }

    // Delete room state from memory
    this.rooms.delete(code);
  }
}

export const roomManager = new RoomManager();
