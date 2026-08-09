import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import rateLimit from 'express-rate-limit';
import { 
  initiateMultipartUpload, 
  getPresignedPartUrl, 
  completeMultipartUpload, 
  getDownloadUrl,
  getStorageMode 
} from '../services/s3Service.js';
import { roomManager } from '../services/roomManager.js';

const router = express.Router();
const upload = multer({ limits: { fileSize: 100 * 1024 * 1024 } }); // 100MB chunk max for local fallback

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UPLOADS_DIR = path.resolve(__dirname, '../uploads');

// Specific Rate Limiters
const initiateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 30, // Max 30 room creations per IP per 10 min
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Upload initiation limit reached. Please wait before creating new share rooms.' },
});

const approveLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 50, // Max 50 download approvals per IP per 5 min
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Approval request limit reached. Please wait.' },
});

/**
 * 1. Initiate Multipart Upload for Single or Multiple Files & Create Room Code
 */
router.post('/initiate', initiateLimiter, async (req, res) => {
  try {
    const { uploaderName, files, fileName, fileSize, fileType, ttlMinutes } = req.body;

    if (!uploaderName) {
      return res.status(400).json({ error: 'Uploader name is required.' });
    }

    let inputFiles = [];
    if (Array.isArray(files) && files.length > 0) {
      inputFiles = files;
    } else if (fileName && fileSize) {
      inputFiles = [{ fileName, fileSize, fileType }];
    } else {
      return res.status(400).json({ error: 'At least one file (fileName & fileSize) is required.' });
    }

    const processedFiles = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const item = inputFiles[i];
      const sanitizedFileName = path.basename(item.fileName).replace(/[^a-zA-Z0-9.-]/g, '_');
      const storageKey = `${Date.now()}_${uuidv4().substring(0, 8)}_${i}_${sanitizedFileName}`;

      const uploadSession = await initiateMultipartUpload({
        key: storageKey,
        mimeType: item.fileType,
      });

      processedFiles.push({
        id: item.id || `file_${i}_${Date.now()}`,
        fileName: item.fileName,
        fileSize: item.fileSize,
        fileType: item.fileType || 'application/octet-stream',
        uploadId: uploadSession.uploadId,
        storageKey,
      });
    }

    const room = roomManager.createRoom({
      uploaderName,
      files: processedFiles,
      ttlMinutes: parseFloat(ttlMinutes) || 1.5,
    });

    res.json({
      code: room.code,
      files: processedFiles,
      // Backward compatibility fields
      uploadId: processedFiles[0]?.uploadId,
      storageKey: processedFiles[0]?.storageKey,
      ttlMinutes: room.ttlMinutes,
      expiresAt: room.expiresAt,
      storageMode: getStorageMode(),
    });
  } catch (err) {
    console.error('[Route Error /initiate]:', err);
    res.status(500).json({ error: err.message || 'Failed to initiate upload session.' });
  }
});

/**
 * 2. Get Presigned URL for Uploading Part Number X
 */
router.post('/presigned-part', async (req, res) => {
  try {
    const { storageKey, uploadId, partNumber } = req.body;

    if (!storageKey || !uploadId || !partNumber) {
      return res.status(400).json({ error: 'storageKey, uploadId, and partNumber are required.' });
    }

    const partInfo = await getPresignedPartUrl({
      key: storageKey,
      uploadId,
      partNumber: parseInt(partNumber, 10),
    });

    res.json(partInfo);
  } catch (err) {
    console.error('[Route Error /presigned-part]:', err);
    res.status(500).json({ error: err.message || 'Failed to get presigned part URL.' });
  }
});

/**
 * 3. Local Chunk Upload Endpoint (Used when STORAGE_MODE = 'local')
 */
router.put('/local-part', express.raw({ type: '*/*', limit: '100mb' }), (req, res) => {
  try {
    const { key, partNumber } = req.query;

    if (!key || !partNumber) {
      return res.status(400).json({ error: 'key and partNumber parameters are required.' });
    }

    const safeKey = path.basename(String(key));
    const fileDir = path.resolve(UPLOADS_DIR, safeKey);
    if (!fileDir.startsWith(UPLOADS_DIR)) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    if (!fs.existsSync(fileDir)) {
      fs.mkdirSync(fileDir, { recursive: true });
    }

    const safePartNum = parseInt(partNumber, 10);
    if (isNaN(safePartNum) || safePartNum < 1) {
      return res.status(400).json({ error: 'Invalid part number.' });
    }

    const partPath = path.join(fileDir, `part_${safePartNum}`);
    fs.writeFileSync(partPath, req.body);

    const etag = `local_etag_${safePartNum}_${Date.now()}`;
    res.setHeader('ETag', `"${etag}"`);
    res.json({ ETag: `"${etag}"`, partNumber: safePartNum });
  } catch (err) {
    console.error('[Route Error /local-part]:', err);
    res.status(500).json({ error: err.message || 'Local part write failed.' });
  }
});

/**
 * 4. Complete Multipart Upload (Supports single or multiple file completion)
 */
router.post('/complete', async (req, res) => {
  try {
    const { code, fileCompletions, uploadId, storageKey, parts } = req.body;

    if (!code) {
      return res.status(400).json({ error: 'Room code is required.' });
    }

    let completions = [];
    if (Array.isArray(fileCompletions) && fileCompletions.length > 0) {
      completions = fileCompletions;
    } else if (uploadId && storageKey && parts) {
      completions = [{ uploadId, storageKey, parts }];
    } else {
      return res.status(400).json({ error: 'Valid file completions payload is required.' });
    }

    for (const item of completions) {
      await completeMultipartUpload({
        key: item.storageKey,
        uploadId: item.uploadId,
        parts: item.parts,
      });
    }

    const room = roomManager.markUploadComplete(code, req.app.get('io'));

    if (!room) {
      return res.status(404).json({ error: 'Room expired or not found.' });
    }

    res.json({
      status: 'completed',
      code: room.code,
      expiresAt: room.expiresAt,
    });
  } catch (err) {
    console.error('[Route Error /complete]:', err);
    res.status(500).json({ error: err.message || 'Failed to complete multipart upload.' });
  }
});

/**
 * 5. Get Public Room Metadata (Receiver info check)
 */
router.get('/room/:code', (req, res) => {
  const code = req.params.code;
  const room = roomManager.getRoom(code);

  if (!room) {
    return res.status(404).json({ error: 'Room not found or expired.' });
  }

  res.json({
    code: room.code,
    uploaderName: room.uploaderName,
    files: room.files || [],
    totalFileSize: room.totalFileSize || room.fileSize || 0,
    fileName: room.fileName,
    fileSize: room.fileSize,
    fileType: room.fileType,
    status: room.status,
    ttlMinutes: room.ttlMinutes,
    expiresAt: room.expiresAt,
    receivers: room.receivers || [],
    // Backward compatibility
    receiverInfo: room.receivers?.[0] ? { receiverName: room.receivers[0].receiverName, code: room.code } : null,
    approvalState: room.receivers?.[0]?.approvalState || null,
    downloadUrls: room.receivers?.[0]?.downloadUrls || null,
  });
});

/**
 * 5b. Close Room & Delete S3 Files Immediately (Uploader manual close)
 */
router.post('/room/:code/close', async (req, res) => {
  try {
    const code = req.params.code;
    const room = roomManager.getRoom(code);
    if (!room) {
      return res.json({ status: 'closed', message: 'Room already closed or expired.' });
    }

    await roomManager.destroyRoom(code, 'closed_by_uploader', req.app.get('io'));
    res.json({ status: 'closed', message: 'Room closed and files deleted successfully.' });
  } catch (err) {
    console.error('[Route Error /room/close]:', err);
    res.status(500).json({ error: err.message || 'Failed to close room.' });
  }
});

/**
 * 6. Generate Presigned Download URLs for Approved Receiver
 */
router.post('/approve', approveLimiter, async (req, res) => {
  try {
    const { code } = req.body;
    const room = roomManager.getRoom(code);

    if (!room) {
      return res.status(404).json({ error: 'Room expired or not found.' });
    }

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

    res.json({
      downloadUrls,
      downloadUrl: downloadUrls[0]?.downloadUrl, // Single file fallback
    });
  } catch (err) {
    console.error('[Route Error /approve]:', err);
    res.status(500).json({ error: err.message || 'Failed to generate download URL.' });
  }
});

/**
 * 7. Local File Download Endpoint (Fallback for Local mode)
 */
router.get('/download/:fileKey', (req, res) => {
  const { fileKey } = req.params;
  const originalName = req.query.filename || 'downloaded_file';

  const safeFileKey = path.basename(fileKey);
  const filePath = path.resolve(UPLOADS_DIR, safeFileKey);

  if (!filePath.startsWith(UPLOADS_DIR) || !fs.existsSync(filePath)) {
    return res.status(404).send('File not found or has expired.');
  }

  res.download(filePath, path.basename(String(originalName)));
});

export default router;
