const { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const axios = require('axios');

const ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const ENDPOINT = process.env.R2_ENDPOINT;
const BUCKET_NAME = process.env.R2_BUCKET_NAME || 'terabox-thumbnail';

let s3Client = null;

if (ACCESS_KEY_ID && SECRET_ACCESS_KEY && ENDPOINT) {
  s3Client = new S3Client({
    region: 'auto',
    endpoint: ENDPOINT,
    credentials: {
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
    },
  });
}

/**
 * Checks if a file exists in the R2 bucket.
 * @param {string} key - File path key inside bucket.
 * @returns {Promise<boolean>}
 */
async function fileExistsInR2(key) {
  if (!s3Client) return false;
  try {
    const command = new HeadObjectCommand({
      Bucket: BUCKET_NAME,
      Key: key,
    });
    await s3Client.send(command);
    return true;
  } catch (err) {
    if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
      return false;
    }
    console.error(`[R2] HeadObject error for ${key}:`, err.message);
    return false;
  }
}

/**
 * Uploads a file (from buffer) to the R2 bucket.
 * @param {string} key - File path key inside bucket.
 * @param {Buffer} buffer - File data.
 * @param {string} contentType - Mime type.
 * @returns {Promise<boolean>}
 */
async function uploadToR2(key, buffer, contentType = 'image/jpeg') {
  if (!s3Client) return false;
  try {
    const command = new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: contentType,
    });
    await s3Client.send(command);
    console.log(`[R2] Uploaded file successfully: ${key}`);
    return true;
  } catch (err) {
    console.error(`[R2] Upload failed for ${key}:`, err.message);
    return false;
  }
}

/**
 * Downloads the file from R2 and returns a stream or response body.
 * @param {string} key - File path key inside bucket.
 * @returns {Promise<ReadableStream|null>}
 */
async function getFileStreamFromR2(key) {
  if (!s3Client) return null;
  try {
    const command = new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: key,
    });
    const response = await s3Client.send(command);
    return response.Body; // Node stream
  } catch (err) {
    console.error(`[R2] GetObject failed for ${key}:`, err.message);
    return null;
  }
}

/**
 * Helper to download an image from a URL and upload it directly to R2.
 * @param {string} imageUrl - External image URL (from TeraBox).
 * @param {string} r2Key - Destination key.
 * @returns {Promise<boolean>}
 */
async function uploadFromUrlToR2(imageUrl, r2Key) {
  try {
    const response = await axios.get(imageUrl, {
      responseType: 'arraybuffer',
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.terabox.com/',
      }
    });
    const buffer = Buffer.from(response.data);
    const contentType = response.headers['content-type'] || 'image/jpeg';
    return await uploadToR2(r2Key, buffer, contentType);
  } catch (err) {
    console.error(`[R2] Failed to download/upload image from url ${imageUrl}:`, err.message);
    return false;
  }
}

/**
 * Resolves the public URL of a file key in the R2 bucket.
 * @param {string} key - File path key inside bucket.
 * @returns {string}
 */
function getR2PublicUrl(key) {
  if (process.env.R2_PUBLIC_URL) {
    return `${process.env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
  }
  if (ENDPOINT) {
    const match = ENDPOINT.match(/https:\/\/([a-z0-9]+)\.r2\.cloudflarestorage\.com/i);
    if (match && match[1]) {
      return `https://pub-${match[1]}.r2.dev/${key}`;
    }
  }
  return `https://pub-2f9b1b03585c4c2e1414dd0e60536272.r2.dev/${key}`;
}

module.exports = {
  fileExistsInR2,
  uploadToR2,
  getFileStreamFromR2,
  uploadFromUrlToR2,
  getR2PublicUrl
};
