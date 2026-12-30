import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { S3Client, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';

export const listingUploadsRouter = Router();
listingUploadsRouter.use(requireAuth);
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const partInput = z.object({ key: z.string().min(1).max(500), uploadId: z.string().min(8).max(2048), partNumber: z.number().int().min(1).max(10000) });
const completeInput = z.object({ key: z.string().min(1).max(500), uploadId: z.string().min(8).max(2048), parts: z.array(z.object({ partNumber: z.number().int().min(1).max(10000), etag: z.string().min(1).max(200) })).min(1).max(10000), sizeBytes: z.number().int().positive().max(MAX_VIDEO_BYTES) });
const s3 = env.S3_BUCKET ? new S3Client({ region: env.S3_REGION, ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}) }) : null;

async function ownedKey(key: string, ownerId: string) {
  if (!key.startsWith(`watome/listings/${ownerId}/`)) throw new AppError(403, 'UPLOAD_FORBIDDEN', 'Ce dépôt vidéo ne vous appartient pas.');
}
function storage() {
  if (!s3 || !env.S3_BUCKET) throw new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Le stockage S3 n’est pas configuré sur le serveur.');
  return { s3, bucket: env.S3_BUCKET };
}

listingUploadsRouter.post('/presign', asyncHandler(async (request, response) => {
  const { s3, bucket } = storage();
  const input = z.object({ fileName: z.string().trim().min(1).max(180), contentType: z.enum(['video/mp4', 'video/quicktime', 'video/webm']), sizeBytes: z.number().int().positive().max(MAX_VIDEO_BYTES) }).parse(request.body);
  const extension = input.contentType === 'video/quicktime' ? 'mov' : input.contentType.slice('video/'.length);
  const key = `watome/listings/${request.userId}/${randomUUID()}.${extension}`;
  const created = await s3.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: input.contentType }));
  if (!created.UploadId) throw new AppError(502, 'S3_MULTIPART_FAILED', 'S3 n’a pas ouvert le dépôt vidéo.');
  response.status(201).json({ data: { key, uploadId: created.UploadId, sizeBytes: input.sizeBytes, contentType: input.contentType, partSize: 8 * 1024 * 1024 } });
}));

listingUploadsRouter.post('/sign-part', asyncHandler(async (request, response) => {
  const { s3, bucket } = storage();
  const input = partInput.parse(request.body);
  await ownedKey(input.key, request.userId!);
  const url = await getSignedUrl(s3, new UploadPartCommand({ Bucket: bucket, Key: input.key, UploadId: input.uploadId, PartNumber: input.partNumber }), { expiresIn: 300 });
  response.json({ data: { url } });
}));

listingUploadsRouter.post('/complete', asyncHandler(async (request, response) => {
  const { s3, bucket } = storage();
  const input = completeInput.parse(request.body);
  await ownedKey(input.key, request.userId!);
  const parts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber);
  if (new Set(parts.map((part) => part.partNumber)).size !== parts.length) throw new AppError(400, 'DUPLICATE_PART', 'Le dépôt contient des morceaux en double.');
  await s3.send(new CompleteMultipartUploadCommand({ Bucket: bucket, Key: input.key, UploadId: input.uploadId, MultipartUpload: { Parts: parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })) } }));
  response.json({ data: { key: input.key, sizeBytes: input.sizeBytes } });
}));

listingUploadsRouter.post('/abort', asyncHandler(async (request, response) => {
  const { s3, bucket } = storage();
  const input = partInput.pick({ key: true, uploadId: true }).parse(request.body);
  await ownedKey(input.key, request.userId!);
  await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: input.key, UploadId: input.uploadId }));
  response.status(204).end();
}));
