import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';

export const uploadsRouter = Router();
uploadsRouter.use(requireAuth);
const uploadInput = z.object({ fileName: z.string().trim().min(1).max(180), contentType: z.string().regex(/^(image\/(jpeg|png|webp|heic)|application\/pdf)$/), sizeBytes: z.number().int().positive().max(10 * 1024 * 1024) });
const s3 = env.S3_BUCKET ? new S3Client({ region: env.S3_REGION, ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}) }) : null;

uploadsRouter.post('/projects/:projectId/presign', asyncHandler(async (request, response) => {
  if (!s3 || !env.S3_BUCKET) throw new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Le stockage S3 n’est pas configuré sur le serveur.');
  const projectId = String(request.params.projectId);
  const membership = await prisma.membership.findUnique({ where: { projectId_userId: { projectId, userId: request.userId! } }, select: { active: true } });
  if (!membership?.active) throw new AppError(404, 'PROJECT_NOT_FOUND', 'Chantier introuvable.');
  const input = uploadInput.parse(request.body);
  const extension = input.fileName.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
  const key = `watome/projects/${projectId}/${randomUUID()}.${extension}`;
  const command = new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: key, ContentType: input.contentType, ContentLength: input.sizeBytes });
  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 300 });
  response.json({ data: { key, uploadUrl, contentType: input.contentType, sizeBytes: input.sizeBytes } });
}));

uploadsRouter.get('/download', asyncHandler(async (request, response) => {
  if (!s3 || !env.S3_BUCKET) throw new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Le stockage S3 n’est pas configuré sur le serveur.');
  const key = z.string().min(1).max(500).parse(request.query.key);
  const match = /^watome\/projects\/([^/]+)\//.exec(key);
  if (!match) throw new AppError(400, 'INVALID_OBJECT_KEY', 'Clé S3 invalide.');
  const projectId = match[1]!;
  const membership = await prisma.membership.findUnique({ where: { projectId_userId: { projectId, userId: request.userId! } }, select: { active: true } });
  if (!membership?.active) throw new AppError(404, 'FILE_NOT_FOUND', 'Fichier introuvable.');
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }), { expiresIn: 900 });
  response.setHeader('Cache-Control', 'private, no-store');
  response.json({ data: { url, expiresIn: 900 } });
}));
