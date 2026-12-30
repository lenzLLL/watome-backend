import { Router } from 'express';
import { z } from 'zod';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';

export const listingsRouter = Router();
const s3 = env.S3_BUCKET ? new S3Client({ region: env.S3_REGION, ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}) }) : null;
const listingInput = z.object({
  title: z.string().trim().min(4).max(160),
  description: z.string().trim().min(10).max(1200),
  location: z.string().trim().min(2).max(180),
  price: z.number().int().positive().max(2_000_000_000),
  sale: z.boolean(),
  kind: z.number().int().min(0).max(2),
  videoKey: z.string().min(1).max(500),
  sizeBytes: z.number().int().positive().max(500 * 1024 * 1024),
});

listingsRouter.get('/', asyncHandler(async (_request, response) => {
  const rows = await prisma.listing.findMany({
    where: { active: true },
    include: { owner: { select: { id: true, name: true, photoUrl: true } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  const data = await Promise.all(rows.map(async (listing) => {
    if (!s3 || !env.S3_BUCKET) throw new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Le stockage vidéo n’est pas configuré.');
    const videoUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: listing.videoKey }),
      { expiresIn: 3600 },
    );
    return { ...listing, videoUrl };
  }));
  response.setHeader('Cache-Control', 'public, max-age=30');
  response.json({ data });
}));

listingsRouter.get('/mine', requireAuth, asyncHandler(async (request, response) => {
  const listings = await prisma.listing.findMany({
    where: { ownerId: request.userId },
    orderBy: { createdAt: 'desc' },
  });
  response.json({ data: listings });
}));

listingsRouter.post('/', requireAuth, asyncHandler(async (request, response) => {
  const input = listingInput.parse(request.body);
  if (!input.videoKey.startsWith(`watome/listings/${request.userId}/`)) {
    throw new AppError(403, 'VIDEO_NOT_OWNED', 'La vidéo envoyée ne vous appartient pas.');
  }
  if (!s3 || !env.S3_BUCKET) throw new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Le stockage vidéo n’est pas configuré.');
  const object = await s3.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: input.videoKey }));
  if (object.ContentLength !== input.sizeBytes) {
    throw new AppError(400, 'VIDEO_SIZE_MISMATCH', 'La taille de la vidéo envoyée ne correspond pas.');
  }
  const listing = await prisma.listing.create({
    data: {
      ownerId: request.userId!,
      title: input.title,
      description: input.description,
      location: input.location,
      price: input.price,
      sale: input.sale,
      kind: input.kind,
      videoKey: input.videoKey,
    },
    include: { owner: { select: { id: true, name: true, photoUrl: true } } },
  });
  response.status(201).json({ data: listing });
}));
