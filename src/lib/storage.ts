import { randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { AppError } from '../common/errors.js';

/** File storage: the phone sends and reads files directly, through short-lived signed links. */
export interface Storage {
  presignPut(key: string, contentType: string, sizeBytes: number): Promise<string>;
  presignGet(key: string, expiresIn: number): Promise<string>;
  /** Size of a stored file, or null when it is not there. */
  size(key: string): Promise<number | null>;
  startMultipart(key: string, contentType: string): Promise<string>;
  presignPart(key: string, uploadId: string, partNumber: number): Promise<string>;
  completeMultipart(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void>;
  abortMultipart(key: string, uploadId: string): Promise<void>;
}

function s3Storage(bucket: string): Storage {
  const s3 = new S3Client({ region: env.S3_REGION, ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}) });
  return {
    presignPut: (key, contentType, sizeBytes) => getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: sizeBytes }), { expiresIn: 300 }),
    presignGet: (key, expiresIn) => getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn }),
    async size(key) {
      try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return head.ContentLength ?? null;
      } catch (error) {
        if ((error as { name?: string }).name === 'NotFound' || (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
        throw error;
      }
    },
    async startMultipart(key, contentType) {
      const created = await s3.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }));
      if (!created.UploadId) throw new AppError(502, 'S3_MULTIPART_FAILED', 'Le stockage n’a pas ouvert l’envoi de la vidéo.');
      return created.UploadId;
    },
    presignPart: (key, uploadId, partNumber) => getSignedUrl(s3, new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }), { expiresIn: 300 }),
    async completeMultipart(key, uploadId, parts) {
      await s3.send(new CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) } }));
    },
    async abortMultipart(key, uploadId) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
    },
  };
}

let current: Storage | null = env.S3_BUCKET ? s3Storage(env.S3_BUCKET) : null;

/** Tests put an in-memory storage in place of S3. */
export function setStorage(storage: Storage | null) {
  current = storage;
}

export function storage(): Storage {
  if (!current) throw new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Le stockage des fichiers n’est pas configuré sur le serveur.');
  return current;
}

/** A readable link for a stored file (an hour), or null. Signing needs no network. */
export async function mediaUrl(key: string | null | undefined): Promise<string | null> {
  if (!key || !current) return null;
  return current.presignGet(key, 3600);
}

export async function mediaUrls(keys: string[]): Promise<string[]> {
  if (!current) return [];
  return Promise.all(keys.map((key) => current!.presignGet(key, 3600)));
}

/** A new key under a prefix, keeping a safe file extension. */
export function newKey(prefix: string, fileName: string) {
  const extension = fileName.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
  return `${prefix}/${randomUUID()}.${extension}`;
}
