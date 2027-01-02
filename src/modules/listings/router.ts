import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Listing, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { optionalAuth, requireAuth } from '../../common/middleware/auth.js';
import { amount, date, keyIn, latitude, longitude, nextCursor, optionalText, page, param, storageKey, text, userId, userPrefix } from '../../common/http.js';
import { mediaUrl, mediaUrls } from '../../lib/storage.js';
import { fcfa, notify } from '../notifications/service.js';

/** Houses, land, flats and shops for sale or rent; the video feed; favourites and alerts. */
export const listingsRouter = Router();

const owner = { select: { id: true, name: true, photoUrl: true } } as const;

/** What a visitor sees: links instead of stored files, never the owner's phone. */
async function view(listing: Listing & { owner?: { id: string; name: string; photoUrl: string | null } }, me?: string, favorites?: Set<string>) {
  const { videoKey, coverKey, photoKeys, ...rest } = listing;
  const photoUrls = await mediaUrls(photoKeys);
  return {
    ...rest,
    hasVideo: !!videoKey,
    videoUrl: await mediaUrl(videoKey),
    coverUrl: (await mediaUrl(coverKey)) ?? photoUrls[0] ?? null,
    photoUrls,
    mine: !!me && listing.ownerId === me,
    favorite: favorites?.has(listing.id) ?? false,
  };
}

async function favoritesOf(me: string | undefined, ids: string[]) {
  if (!me || !ids.length) return new Set<string>();
  const rows = await prisma.listingFavorite.findMany({ where: { userId: me, listingId: { in: ids } }, select: { listingId: true } });
  return new Set(rows.map((r) => r.listingId));
}

const filters = z.object({
  sale: z.enum(['1', '0', 'true', 'false']).transform((v) => v === '1' || v === 'true').optional(),
  kind: z.coerce.number().int().min(0).max(3).optional(),
  city: optionalText(80),
  q: optionalText(80),
  minPrice: z.coerce.number().int().nonnegative().optional(),
  maxPrice: z.coerce.number().int().positive().optional(),
  bedrooms: z.coerce.number().int().min(0).max(50).optional(),
  verified: z.enum(['1', 'true']).optional(),
  video: z.enum(['1', 'true']).optional(),
});

function where(request: Request): Prisma.ListingWhereInput {
  const f = filters.parse(request.query);
  return {
    status: 'ONLINE',
    ...(f.sale !== undefined ? { sale: f.sale } : {}),
    ...(f.kind !== undefined ? { kind: f.kind } : {}),
    ...(f.city ? { OR: [{ city: { equals: f.city, mode: 'insensitive' } }, { location: { contains: f.city, mode: 'insensitive' } }] } : {}),
    ...(f.q ? { AND: [{ OR: [{ title: { contains: f.q, mode: 'insensitive' } }, { description: { contains: f.q, mode: 'insensitive' } }, { location: { contains: f.q, mode: 'insensitive' } }] }] } : {}),
    ...(f.minPrice !== undefined || f.maxPrice !== undefined ? { price: { ...(f.minPrice !== undefined ? { gte: f.minPrice } : {}), ...(f.maxPrice !== undefined ? { lte: f.maxPrice } : {}) } } : {}),
    ...(f.bedrooms !== undefined ? { bedrooms: { gte: f.bedrooms } } : {}),
    ...(f.verified ? { titleVerified: true } : {}),
    ...(f.video ? { videoKey: { not: null } } : {}),
  };
}

listingsRouter.get('/', optionalAuth, asyncHandler(async (request, response) => {
  const paging = page(request, 30);
  const rows = await prisma.listing.findMany({ where: where(request), include: { owner }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...paging });
  const favorites = await favoritesOf(request.userId, rows.map((r) => r.id));
  response.json({ data: await Promise.all(rows.map((r) => view(r, request.userId, favorites))), nextCursor: nextCursor(rows, paging.take) });
}));

/** The vertical video feed: online listings that have a video tour. */
listingsRouter.get('/feed', optionalAuth, asyncHandler(async (request, response) => {
  const paging = page(request, 10);
  const rows = await prisma.listing.findMany({ where: { ...where(request), videoKey: { not: null } }, include: { owner }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...paging });
  const favorites = await favoritesOf(request.userId, rows.map((r) => r.id));
  response.json({ data: await Promise.all(rows.map((r) => view(r, request.userId, favorites))), nextCursor: nextCursor(rows, paging.take) });
}));

listingsRouter.get('/mine', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const rows = await prisma.listing.findMany({ where: { ownerId: me }, orderBy: { createdAt: 'desc' } });
  response.json({ data: await Promise.all(rows.map((r) => view(r, me))) });
}));

listingsRouter.get('/favorites', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const rows = await prisma.listingFavorite.findMany({ where: { userId: me, listing: { status: { in: ['ONLINE', 'PAUSED', 'SOLD'] } } }, include: { listing: { include: { owner } } }, orderBy: { createdAt: 'desc' } });
  const all = new Set(rows.map((r) => r.listingId));
  response.json({ data: await Promise.all(rows.map((r) => view(r.listing, me, all))) });
}));

// Saved searches (alerts) --------------------------------------------------

const searchInput = z.object({ label: text(2, 80), sale: z.boolean().optional(), kind: z.number().int().min(0).max(3).optional(), city: optionalText(80), maxPrice: amount.optional(), verifiedOnly: z.boolean().default(false) });

listingsRouter.get('/searches', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const searches = await prisma.savedSearch.findMany({ where: { userId: me }, orderBy: { createdAt: 'desc' } });
  // How many new listings match each search since it was last opened.
  const data = await Promise.all(searches.map(async (s) => ({
    ...s,
    fresh: await prisma.listing.count({ where: { status: 'ONLINE', ownerId: { not: me }, createdAt: { gt: s.lastSeenAt }, ...(s.sale !== null ? { sale: s.sale } : {}), ...(s.kind !== null ? { kind: s.kind } : {}), ...(s.city ? { city: { equals: s.city, mode: 'insensitive' } } : {}), ...(s.maxPrice ? { price: { lte: s.maxPrice } } : {}), ...(s.verifiedOnly ? { titleVerified: true } : {}) } }),
  })));
  response.json({ data });
}));

listingsRouter.post('/searches', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const input = searchInput.parse(request.body);
  if ((await prisma.savedSearch.count({ where: { userId: me } })) >= 20) throw new AppError(409, 'TOO_MANY_SEARCHES', 'Vous avez déjà 20 alertes : supprimez-en une.');
  response.status(201).json({ data: await prisma.savedSearch.create({ data: { userId: me, ...input } }) });
}));

listingsRouter.post('/searches/:searchId/seen', requireAuth, asyncHandler(async (request, response) => {
  const { count } = await prisma.savedSearch.updateMany({ where: { id: param(request, 'searchId'), userId: userId(request) }, data: { lastSeenAt: new Date() } });
  if (!count) throw new AppError(404, 'SEARCH_NOT_FOUND', 'Alerte introuvable.');
  response.status(204).end();
}));

listingsRouter.delete('/searches/:searchId', requireAuth, asyncHandler(async (request, response) => {
  const { count } = await prisma.savedSearch.deleteMany({ where: { id: param(request, 'searchId'), userId: userId(request) } });
  if (!count) throw new AppError(404, 'SEARCH_NOT_FOUND', 'Alerte introuvable.');
  response.status(204).end();
}));

// One listing --------------------------------------------------------------

listingsRouter.get('/:listingId', optionalAuth, asyncHandler(async (request, response) => {
  const listing = await prisma.listing.findUnique({ where: { id: param(request, 'listingId') }, include: { owner } });
  const me = request.userId;
  if (!listing || (listing.status === 'ARCHIVED' && listing.ownerId !== me) || (listing.status === 'PAUSED' && listing.ownerId !== me)) throw new AppError(404, 'LISTING_NOT_FOUND', 'Annonce introuvable.');
  if (listing.ownerId !== me) await prisma.listing.update({ where: { id: listing.id }, data: { views: { increment: 1 } } });
  response.json({ data: await view(listing, me, await favoritesOf(me, [listing.id])) });
}));

const listingFields = {
  title: text(4, 160),
  description: text(10, 3000),
  location: text(2, 180),
  city: optionalText(80),
  price: amount,
  sale: z.boolean(),
  kind: z.number().int().min(0).max(3),
  features: z.array(text(2, 60)).max(30),
  surfaceM2: z.number().int().positive().max(10_000_000).optional(),
  landM2: z.number().int().positive().max(100_000_000).optional(),
  bedrooms: z.number().int().min(0).max(50).optional(),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
};

function mediaFields(me: string) {
  const own = keyIn(userPrefix(me));
  // Videos sent before v2 were stored under watome/listings/<id>/.
  const video = storageKey.refine((k) => !k.includes('..') && (k.startsWith(`${userPrefix(me)}videos/`) || k.startsWith(`watome/listings/${me}/`)), 'Cette vidéo ne vous appartient pas.');
  return { photoKeys: z.array(own).max(15), coverKey: own.nullable().optional(), videoKey: video.nullable().optional() };
}

listingsRouter.post('/', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const media = mediaFields(me);
  const input = z.object({ ...listingFields, features: listingFields.features.default([]), photoKeys: media.photoKeys.default([]), coverKey: media.coverKey, videoKey: media.videoKey, propertyId: z.string().min(1).optional(), unitId: z.string().min(1).optional(), projectId: z.string().min(1).optional() }).parse(request.body);
  if (!input.photoKeys.length && !input.videoKey) throw new AppError(400, 'MEDIA_REQUIRED', 'Ajoutez au moins une photo ou une vidéo.');
  let titleVerified = false;
  if (input.propertyId) {
    const role = await prisma.propertyMember.findUnique({ where: { propertyId_userId: { propertyId: input.propertyId, userId: me } } });
    if (!role) throw new AppError(403, 'PROPERTY_FORBIDDEN', 'Ce bien ne vous appartient pas.');
    if (input.unitId && !(await prisma.unit.count({ where: { id: input.unitId, propertyId: input.propertyId } }))) throw new AppError(400, 'UNIT_NOT_FOUND', 'Logement introuvable.');
  }
  if (input.projectId) {
    const m = await prisma.membership.findUnique({ where: { projectId_userId: { projectId: input.projectId, userId: me } } });
    if (m?.role !== 'OWNER') throw new AppError(403, 'PROJECT_FORBIDDEN', 'Seul le propriétaire du chantier peut le mettre en annonce.');
    // A house built and followed in Watome, on a land whose title the expert checked.
    titleVerified = (await prisma.landInfo.findUnique({ where: { projectId: input.projectId } }))?.titleVerified ?? false;
  }
  const listing = await prisma.listing.create({ data: { ownerId: me, ...input, coverKey: input.coverKey ?? null, videoKey: input.videoKey ?? null, titleVerified }, include: { owner } });
  await alertSearchers(listing);
  response.status(201).json({ data: await view(listing, me) });
}));

/** Tells the people whose alert matches the new listing. */
async function alertSearchers(listing: Listing) {
  const searches = await prisma.savedSearch.findMany({
    where: {
      userId: { not: listing.ownerId },
      AND: [
        { OR: [{ sale: null }, { sale: listing.sale }] },
        { OR: [{ kind: null }, { kind: listing.kind }] },
        { OR: [{ maxPrice: null }, { maxPrice: { gte: listing.price } }] },
        listing.city ? { OR: [{ city: null }, { city: { equals: listing.city, mode: 'insensitive' } }] } : { city: null },
        ...(listing.titleVerified ? [] : [{ verifiedOnly: false }]),
      ],
    },
    select: { userId: true, label: true },
    take: 500,
  });
  await notify(searches.map((s) => s.userId), { kind: 'LISTING_MATCH', title: 'Nouvelle annonce pour vous', body: `${listing.title}, ${fcfa(listing.price)}${listing.sale ? '' : ' par mois'}`, entity: 'Listing', entityId: listing.id });
}

async function ownListing(request: Request) {
  const listing = await prisma.listing.findUnique({ where: { id: param(request, 'listingId') } });
  if (!listing || listing.ownerId !== userId(request)) throw new AppError(404, 'LISTING_NOT_FOUND', 'Annonce introuvable.');
  return listing;
}

listingsRouter.patch('/:listingId', requireAuth, asyncHandler(async (request, response) => {
  const listing = await ownListing(request);
  const media = mediaFields(listing.ownerId);
  const input = z.object({ ...listingFields, ...media, status: z.enum(['ONLINE', 'PAUSED', 'SOLD', 'ARCHIVED']) }).partial().parse(request.body);
  const updated = await prisma.listing.update({ where: { id: listing.id }, data: input, include: { owner } });
  response.json({ data: await view(updated, listing.ownerId) });
}));

listingsRouter.delete('/:listingId', requireAuth, asyncHandler(async (request, response) => {
  const listing = await ownListing(request);
  await prisma.listing.delete({ where: { id: listing.id } });
  response.status(204).end();
}));

listingsRouter.post('/:listingId/favorite', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const listing = await prisma.listing.findUnique({ where: { id: param(request, 'listingId') }, select: { id: true, status: true } });
  if (!listing || listing.status === 'ARCHIVED') throw new AppError(404, 'LISTING_NOT_FOUND', 'Annonce introuvable.');
  await prisma.listingFavorite.upsert({ where: { userId_listingId: { userId: me, listingId: listing.id } }, create: { userId: me, listingId: listing.id }, update: {} });
  response.status(204).end();
}));

listingsRouter.delete('/:listingId/favorite', requireAuth, asyncHandler(async (request, response) => {
  await prisma.listingFavorite.deleteMany({ where: { userId: userId(request), listingId: param(request, 'listingId') } });
  response.status(204).end();
}));

/** Calling, writing or asking for a visit: the owner is told, and the caller gets the number. */
listingsRouter.post('/:listingId/contacts', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const input = z.object({ kind: z.enum(['CALL', 'WHATSAPP', 'VISIT']), message: optionalText(1000), visitAt: date.optional() }).parse(request.body);
  const listing = await prisma.listing.findUnique({ where: { id: param(request, 'listingId') }, include: { owner: { select: { id: true, name: true, phone: true } } } });
  if (!listing || listing.status !== 'ONLINE') throw new AppError(404, 'LISTING_NOT_FOUND', 'Annonce introuvable.');
  if (listing.ownerId === me) throw new AppError(400, 'OWN_LISTING', 'C’est votre annonce.');
  if (input.kind === 'VISIT' && !input.visitAt) throw new AppError(400, 'DATE_REQUIRED', 'Choisissez le jour de la visite.');
  const visitor = await prisma.user.findUniqueOrThrow({ where: { id: me }, select: { name: true } });
  await prisma.$transaction([
    prisma.listingContact.create({ data: { listingId: listing.id, userId: me, kind: input.kind, message: input.message ?? null, visitAt: input.visitAt ?? null } }),
    prisma.listing.update({ where: { id: listing.id }, data: input.kind === 'VISIT' ? { visits: { increment: 1 } } : { contacts: { increment: 1 } } }),
  ]);
  const body = input.kind === 'VISIT' ? `${visitor.name} demande une visite le ${input.visitAt!.toISOString().slice(0, 10)}.` : `${visitor.name} vous contacte${input.message ? ` : ${input.message}` : '.'}`;
  await notify([listing.ownerId], { kind: `LISTING_${input.kind}`, title: listing.title, body, entity: 'Listing', entityId: listing.id }, me);
  response.status(201).json({ data: { phone: listing.owner.phone, name: listing.owner.name } });
}));

listingsRouter.get('/:listingId/contacts', requireAuth, asyncHandler(async (request, response) => {
  const listing = await ownListing(request);
  const rows = await prisma.listingContact.findMany({ where: { listingId: listing.id }, include: { user: { select: { id: true, name: true, phone: true } } }, orderBy: { createdAt: 'desc' }, take: 200 });
  response.json({ data: rows });
}));
