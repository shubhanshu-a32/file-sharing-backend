import 'dotenv/config';
import { 
  S3Client, 
  CreateMultipartUploadCommand, 
  UploadPartCommand, 
  CompleteMultipartUploadCommand, 
  GetObjectCommand, 
  DeleteObjectCommand,
  PutObjectCommand
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UPLOADS_DIR = path.join(__dirname, '../uploads');

// Ensure local uploads directory exists
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

let s3Client = null;
const isS3Configured = process.env.STORAGE_MODE === 's3' && 
  Boolean(process.env.AWS_ACCESS_KEY_ID) && 
  Boolean(process.env.AWS_SECRET_ACCESS_KEY) && 
  Boolean(process.env.AWS_S3_BUCKET_NAME);

if (isS3Configured) {
  s3Client = new S3Client({
    region: process.env.AWS_REGION || 'ap-south-1',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });
  console.log(`[Storage] ✅ AWS S3 Mode Active! Bucket: "${process.env.AWS_S3_BUCKET_NAME}", Region: "${process.env.AWS_REGION || 'ap-south-1'}"`);
} else {
  console.log('[Storage] ⚠️ Running in Local Storage Mode (Fallback). Files will be saved locally in backend/uploads.');
  if (process.env.STORAGE_MODE === 's3') {
    console.warn('[Storage Config Warning] STORAGE_MODE is set to "s3", but one or more AWS environment variables (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_S3_BUCKET_NAME) are missing.');
  }
}

export const getStorageMode = () => (isS3Configured ? 's3' : 'local');


/**
 * Initiates a Multipart Upload (S3 or Local)
 */
export async function initiateMultipartUpload({ key, mimeType }) {
  if (isS3Configured) {
    const command = new CreateMultipartUploadCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      ContentType: mimeType || 'application/octet-stream',
    });
    const response = await s3Client.send(command);
    return { uploadId: response.UploadId, key };
  } else {
    // Local mode multipart simulation
    const fileDir = path.join(UPLOADS_DIR, key);
    if (!fs.existsSync(fileDir)) {
      fs.mkdirSync(fileDir, { recursive: true });
    }
    const uploadId = `local_upload_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    return { uploadId, key };
  }
}

/**
 * Gets a Presigned URL for uploading a specific Part (S3) or Local Chunk Endpoint (Local)
 */
export async function getPresignedPartUrl({ key, uploadId, partNumber }) {
  if (isS3Configured) {
    const command = new UploadPartCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    });
    // Presigned URL valid for 1 hour for part upload
    const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
    return { url, partNumber };
  } else {
    // Local chunk upload URL endpoint
    const url = `http://localhost:${process.env.PORT || 5000}/api/upload/local-part?key=${encodeURIComponent(key)}&uploadId=${uploadId}&partNumber=${partNumber}`;
    return { url, partNumber };
  }
}

/**
 * Completes Multipart Upload
 */
export async function completeMultipartUpload({ key, uploadId, parts }) {
  if (isS3Configured) {
    const sortedParts = parts
      .map(p => ({ ETag: p.ETag || p.etag, PartNumber: parseInt(p.PartNumber || p.partNumber, 10) }))
      .sort((a, b) => a.PartNumber - b.PartNumber);

    const command = new CompleteMultipartUploadCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: sortedParts },
    });
    await s3Client.send(command);
    return { key, status: 'completed' };
  } else {
    // Merge local chunk files into one final file
    const fileDir = path.join(UPLOADS_DIR, key);
    const finalFilePath = path.join(UPLOADS_DIR, `${key}_final`);

    const sortedParts = parts
      .map(p => parseInt(p.PartNumber || p.partNumber, 10))
      .sort((a, b) => a - b);

    const writeStream = fs.createWriteStream(finalFilePath);

    for (const partNum of sortedParts) {
      const partPath = path.join(fileDir, `part_${partNum}`);
      if (fs.existsSync(partPath)) {
        const partBuffer = fs.readFileSync(partPath);
        writeStream.write(partBuffer);
        fs.unlinkSync(partPath); // Clean up chunk part
      }
    }
    writeStream.end();

    // Clean up temporary folder
    if (fs.existsSync(fileDir)) {
      fs.rmdirSync(fileDir, { recursive: true });
    }

    return { key: `${key}_final`, status: 'completed' };
  }
}

/**
 * Generates Download Link (S3 Presigned GET URL or Local Download API URL)
 */
export async function getDownloadUrl({ key, originalName }) {
  if (isS3Configured) {
    const command = new GetObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      ResponseContentDisposition: `attachment; filename="${encodeURIComponent(originalName)}"`,
    });
    const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
    return url;
  } else {
    const fileKey = key.endsWith('_final') ? key : `${key}_final`;
    return `http://localhost:${process.env.PORT || 5000}/api/upload/download/${fileKey}?filename=${encodeURIComponent(originalName)}`;
  }
}

/**
 * Deletes Object from S3 or Local disk upon room expiration
 */
export async function deleteStoredObject(key) {
  try {
    if (isS3Configured) {
      const command = new DeleteObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET_NAME,
        Key: key,
      });
      await s3Client.send(command);
      console.log(`[Storage] Deleted S3 key: ${key}`);
    } else {
      const finalFilePath = path.join(UPLOADS_DIR, key.endsWith('_final') ? key : `${key}_final`);
      if (fs.existsSync(finalFilePath)) {
        fs.unlinkSync(finalFilePath);
        console.log(`[Storage] Deleted local file: ${finalFilePath}`);
      }
      const dirPath = path.join(UPLOADS_DIR, key);
      if (fs.existsSync(dirPath)) {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.error(`[Storage Error] Failed to delete object ${key}:`, err.message);
  }
}
