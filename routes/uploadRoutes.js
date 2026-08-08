import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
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
const UPLOADS_DIR = path.join(__dirname, '../uploads');

/**
 * 1. Initiate Multipart Upload & Create Room Code
 */
router.post('/initiate', async (req, res) => {
  try {
    const { uploaderName, fileName, fileSize, fileType, ttlMinutes } = req.body;

    if (!uploaderName || !fileName || !fileSize) {
      return res.status(400).json({ error: 'Uploader name, file name, and file size are required.' });
    }

    const sanitizedFileName = path.basename(fileName).replace(/[^a-zA-Z0-9.-]/g, '_');
    const storageKey = `${Date.now()}_${uuidv4().substring(0, 8)}_${sanitizedFileName}`;

    const uploadSession = await initiateMultipartUpload({
      key: storageKey,
      mimeType: fileType,
    });

    const room = roomManager.createRoom({
      uploaderName,
      fileName,
      fileSize,
      fileType: fileType || 'application/octet-stream',
      ttlMinutes: parseFloat(ttlMinutes) || 1.5,
      uploadId: uploadSession.uploadId,
      storageKey,
    });

    res.json({
      code: room.code,
      uploadId: uploadSession.uploadId,
      storageKey,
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

    const fileDir = path.join(UPLOADS_DIR, key);
    if (!fs.existsSync(fileDir)) {
      fs.mkdirSync(fileDir, { recursive: true });
    }

    const partPath = path.join(fileDir, `part_${partNumber}`);
    fs.writeFileSync(partPath, req.body);

    const etag = `local_etag_${partNumber}_${Date.now()}`;
    res.setHeader('ETag', `"${etag}"`);
    res.json({ ETag: `"${etag}"`, partNumber });
  } catch (err) {
    console.error('[Route Error /local-part]:', err);
    res.status(500).json({ error: err.message || 'Local part write failed.' });
  }
});

/**
 * 4. Complete Multipart Upload
 */
router.post('/complete', async (req, res) => {
  try {
    const { code, uploadId, storageKey, parts } = req.body;

    if (!code || !uploadId || !storageKey || !parts) {
      return res.status(400).json({ error: 'code, uploadId, storageKey, and parts are required.' });
    }

    const result = await completeMultipartUpload({
      key: storageKey,
      uploadId,
      parts,
    });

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
    fileName: room.fileName,
    fileSize: room.fileSize,
    fileType: room.fileType,
    status: room.status,
    ttlMinutes: room.ttlMinutes,
    expiresAt: room.expiresAt,
  });
});

/**
 * 6. Generate Presigned / Stream Download URL for Approved Receiver
 */
router.post('/approve', async (req, res) => {
  try {
    const { code } = req.body;
    const room = roomManager.getRoom(code);

    if (!room) {
      return res.status(404).json({ error: 'Room expired or not found.' });
    }

    const downloadUrl = await getDownloadUrl({
      key: room.storageKey,
      originalName: room.fileName,
    });

    res.json({ downloadUrl });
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
  const filePath = path.join(UPLOADS_DIR, fileKey);

  if (!fs.existsSync(filePath)) {
    return res.status(404).send('File not found or has expired.');
  }

  res.download(filePath, originalName);
});

export default router;
