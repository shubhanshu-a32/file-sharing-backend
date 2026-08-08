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
      receiver: null, // { name, socketId }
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
   * Associate receiver details with room
   */
  setReceiver(code, receiverName, socketId) {
    const room = this.rooms.get(code);
    if (room) {
      room.receiver = { name: receiverName, socketId };
    }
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
