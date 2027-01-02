import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { storageKey, text, userId, userPrefix } from '../../common/http.js';
import { newKey, storage } from '../../lib/storage.js';

/**
 * Signed links to send files straight to storage. Personal files (listing photos,
 * service requests, properties) live under watome/users/<id>/; site files are sent
 * through /projects/:projectId/uploads.
 */
export const uploadsRouter = Router();
uploadsRouter.use(requireAuth);

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const PART_SIZE = 8 * 1024 * 1024;

uploadsRouter.post('/', asyncHandler(async (request, response) => {
  const me = userId(request);
  const input = z.object({
    fileName: text(1, 180),
    contentType: z.string().regex(/^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/, 'Photos (JPEG, PNG, WebP, HEIC) et PDF seulement.'),
    sizeBytes: z.number().int().positive().max(25 * 1024 * 1024, 'Le fichier dépasse 25 Mo.'),
  }).parse(request.body);
  const key = newKey(`${userPrefix(me)}media`, input.fileName);
  const uploadUrl = await storage().presignPut(key, input.contentType, input.sizeBytes);
  response.status(201).json({ data: { key, uploadUrl, method: 'PUT', headers: { 'Content-Type': input.contentType } } });
}));

/** A readable link for a file of a site the person belongs to, or one of their own. */
uploadsRouter.get('/download', asyncHandler(async (request, response) => {
  const me = userId(request);
  const key = storageKey.parse(request.query.key);
  const site = /^watome\/projects\/([^/]+)\//.exec(key);
  const allowed = key.startsWith(userPrefix(me)) || (site && (await prisma.membership.findUnique({ where: { projectId_userId: { projectId: site[1]!, userId: me } }, select: { active: true } }))?.active);
  if (!allowed || key.includes('..')) throw new AppError(404, 'FILE_NOT_FOUND', 'Fichier introuvable.');
  const url = await storage().presignGet(key, 900);
  response.setHeader('Cache-Control', 'private, no-store');
  response.json({ data: { url, expiresIn: 900 } });
}));

// Videos of listings: sent in 8 MB parts, so a weak connection can resume ----

function ownVideo(key: string, me: string) {
  // Videos sent before v2 were stored under watome/listings/<id>/.
  if (key.includes('..') || !(key.startsWith(`${userPrefix(me)}videos/`) || key.startsWith(`watome/listings/${me}/`))) {
    throw new AppError(403, 'UPLOAD_FORBIDDEN', 'Cet envoi de vidéo ne vous appartient pas.');
  }
}

const upload = { key: storageKey, uploadId: z.string().min(8).max(2048) };

uploadsRouter.post('/videos', asyncHandler(async (request, response) => {
  const me = userId(request);
  const input = z.object({ fileName: text(1, 180), contentType: z.enum(['video/mp4', 'video/quicktime', 'video/webm']), sizeBytes: z.number().int().positive().max(MAX_VIDEO_BYTES, 'La vidéo dépasse 500 Mo.') }).parse(request.body);
  const extension = input.contentType === 'video/quicktime' ? 'mov' : input.contentType.slice('video/'.length);
  const key = newKey(`${userPrefix(me)}videos`, `video.${extension}`);
  const uploadId = await storage().startMultipart(key, input.contentType);
  response.status(201).json({ data: { key, uploadId, partSize: PART_SIZE, parts: Math.max(1, Math.ceil(input.sizeBytes / PART_SIZE)), sizeBytes: input.sizeBytes } });
}));

uploadsRouter.post('/videos/part', asyncHandler(async (request, response) => {
  const input = z.object({ ...upload, partNumber: z.number().int().min(1).max(10_000) }).parse(request.body);
  ownVideo(input.key, userId(request));
  response.json({ data: { url: await storage().presignPart(input.key, input.uploadId, input.partNumber) } });
}));

uploadsRouter.post('/videos/complete', asyncHandler(async (request, response) => {
  const input = z.object({ ...upload, parts: z.array(z.object({ partNumber: z.number().int().min(1).max(10_000), etag: z.string().min(1).max(200) })).min(1).max(10_000), sizeBytes: z.number().int().positive().max(MAX_VIDEO_BYTES) }).parse(request.body);
  ownVideo(input.key, userId(request));
  const parts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber);
  if (new Set(parts.map((p) => p.partNumber)).size !== parts.length) throw new AppError(400, 'DUPLICATE_PART', 'L’envoi contient des morceaux en double.');
  await storage().completeMultipart(input.key, input.uploadId, parts);
  const size = await storage().size(input.key);
  if (size !== input.sizeBytes) throw new AppError(400, 'VIDEO_SIZE_MISMATCH', 'La vidéo reçue est incomplète : envoyez-la à nouveau.');
  response.json({ data: { key: input.key, sizeBytes: size } });
}));

uploadsRouter.post('/videos/abort', asyncHandler(async (request, response) => {
  const input = z.object(upload).parse(request.body);
  ownVideo(input.key, userId(request));
  await storage().abortMultipart(input.key, input.uploadId);
  response.status(204).end();
}));
