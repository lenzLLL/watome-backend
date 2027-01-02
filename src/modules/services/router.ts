import { Router, type Request } from 'express';
import { z } from 'zod';
import type { JobStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { optionalAuth, requireAuth } from '../../common/middleware/auth.js';
import { amount, currentPeriod, date, keyIn, latitude, longitude, monthRange, nextCursor, optionalText, page, param, phone, text, userId, userPrefix } from '../../common/http.js';
import { mediaUrl, mediaUrls } from '../../lib/storage.js';
import { fcfa, notify } from '../notifications/service.js';
import { openServiceRequest, TRADE_NAMES, TRADES } from './service.js';

/**
 * Craftsmen and services: a request, quotes, the accepted quote becomes a job whose
 * money waits in escrow until the client confirms the end. The escrow is recorded here;
 * the payment itself (Mobile Money) is not wired yet.
 */
export const servicesRouter = Router();

const trade = z.enum(TRADE_NAMES);

servicesRouter.get('/trades', (_request, response) => {
  response.setHeader('Cache-Control', 'public, max-age=3600');
  response.json({ data: TRADES });
});

// Craftsmen profiles ---------------------------------------------------------

async function artisanView<T extends { photoKeys: string[] }>(profile: T) {
  return { ...profile, photoUrls: await mediaUrls(profile.photoKeys) };
}

servicesRouter.get('/artisans', optionalAuth, asyncHandler(async (request, response) => {
  const filters = z.object({ trade: trade.optional(), city: optionalText(80), verified: z.enum(['1', 'true']).optional(), available: z.enum(['1', 'true']).optional() }).parse(request.query);
  const paging = page(request, 30);
  const rows = await prisma.artisanProfile.findMany({
    where: {
      businessName: { not: 'Compte supprimé' },
      ...(filters.trade ? { trades: { has: filters.trade } } : {}),
      ...(filters.city ? { city: { equals: filters.city, mode: 'insensitive' } } : {}),
      ...(filters.verified ? { verified: true } : {}),
      ...(filters.available ? { available: true } : {}),
    },
    orderBy: [{ verified: 'desc' }, { rating: 'desc' }, { jobsCount: 'desc' }, { id: 'asc' }],
    ...paging,
  });
  // The phone is given once a quote is accepted, not to anyone browsing.
  const data = await Promise.all(rows.map(async ({ phone: _phone, ...p }) => artisanView(p)));
  response.json({ data, nextCursor: nextCursor(rows, paging.take) });
}));

servicesRouter.get('/artisans/:artisanId', optionalAuth, asyncHandler(async (request, response) => {
  const profile = await prisma.artisanProfile.findUnique({ where: { id: param(request, 'artisanId') }, include: { reviews: { orderBy: { createdAt: 'desc' }, take: 20, include: { author: { select: { id: true, name: true } } } } } });
  if (!profile) throw new AppError(404, 'ARTISAN_NOT_FOUND', 'Artisan introuvable.');
  const { phone: _phone, ...rest } = profile;
  response.json({ data: await artisanView(rest) });
}));

servicesRouter.use(requireAuth);

async function myArtisan(request: Request) {
  const profile = await prisma.artisanProfile.findUnique({ where: { userId: userId(request) } });
  if (!profile) throw new AppError(403, 'NOT_ARTISAN', 'Créez d’abord votre profil d’artisan.');
  return profile;
}

servicesRouter.get('/artisan-profile', asyncHandler(async (request, response) => {
  const profile = await prisma.artisanProfile.findUnique({ where: { userId: userId(request) } });
  response.json({ data: profile ? await artisanView(profile) : null });
}));

servicesRouter.put('/artisan-profile', asyncHandler(async (request, response) => {
  const me = userId(request);
  const input = z.object({
    businessName: text(2, 120),
    trades: z.array(trade).min(1).max(5).transform((v) => [...new Set(v)]),
    bio: optionalText(1500),
    since: z.number().int().min(1950).max(2100).optional(),
    city: text(2, 80),
    district: optionalText(80),
    phone: phone.optional(),
    available: z.boolean().default(true),
    replyMinutes: z.number().int().min(1).max(10_080).optional(),
    prices: z.array(z.object({ label: text(2, 120), amount })).max(30).default([]),
    photoKeys: z.array(keyIn(userPrefix(me))).max(20).default([]),
  }).parse(request.body);
  const profile = await prisma.artisanProfile.upsert({ where: { userId: me }, create: { userId: me, ...input }, update: input });
  const user = await prisma.user.findUniqueOrThrow({ where: { id: me }, select: { profiles: true } });
  if (!user.profiles.includes('ARTISAN')) await prisma.user.update({ where: { id: me }, data: { profiles: { push: 'ARTISAN' } } });
  response.json({ data: await artisanView(profile) });
}));

// Requests -----------------------------------------------------------------

servicesRouter.post('/requests', asyncHandler(async (request, response) => {
  const me = userId(request);
  const input = z.object({
    trade,
    description: text(5, 2000),
    photoKeys: z.array(keyIn(userPrefix(me))).max(10).default([]),
    placeLabel: text(2, 180),
    city: optionalText(80),
    latitude: latitude.optional(),
    longitude: longitude.optional(),
    when: z.enum(['URGENT', 'TODAY', 'WEEK', 'DATE']).default('TODAY'),
    wantedAt: date.optional(),
  }).parse(request.body);
  if (input.when === 'DATE' && !input.wantedAt) throw new AppError(400, 'DATE_REQUIRED', 'Choisissez le jour souhaité.');
  response.status(201).json({ data: await openServiceRequest(me, input) });
}));

servicesRouter.get('/requests/mine', asyncHandler(async (request, response) => {
  const rows = await prisma.serviceRequest.findMany({
    where: { clientId: userId(request) },
    include: { quotes: { where: { status: { in: ['SENT', 'ACCEPTED'] } }, include: { artisan: { select: { id: true, businessName: true, rating: true, reviewsCount: true, verified: true } } }, orderBy: { price: 'asc' } }, job: true },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  response.json({ data: await Promise.all(rows.map(async (r) => ({ ...r, photoUrls: await mediaUrls(r.photoKeys) }))) });
}));

servicesRouter.get('/requests/:requestId', asyncHandler(async (request, response) => {
  const me = userId(request);
  const found = await prisma.serviceRequest.findUnique({ where: { id: param(request, 'requestId') }, include: { client: { select: { id: true, name: true } }, quotes: { include: { artisan: { select: { id: true, userId: true, businessName: true, rating: true, reviewsCount: true, verified: true, replyMinutes: true } } }, orderBy: { price: 'asc' } }, job: true } });
  if (!found) throw new AppError(404, 'REQUEST_NOT_FOUND', 'Demande introuvable.');
  const artisan = await prisma.artisanProfile.findUnique({ where: { userId: me } });
  const client = found.clientId === me;
  // A craftsman sees an open request of his trade, or one he quoted on; only his own quote.
  const quoted = artisan && found.quotes.some((q) => q.artisanId === artisan.id);
  if (!client && !(artisan && (quoted || (found.status === 'OPEN' && artisan.trades.includes(found.trade))))) throw new AppError(404, 'REQUEST_NOT_FOUND', 'Demande introuvable.');
  const quotes = client ? found.quotes : found.quotes.filter((q) => q.artisanId === artisan?.id);
  response.json({ data: { ...found, quotes, photoUrls: await mediaUrls(found.photoKeys) } });
}));

servicesRouter.post('/requests/:requestId/cancel', asyncHandler(async (request, response) => {
  const me = userId(request);
  const found = await prisma.serviceRequest.findFirst({ where: { id: param(request, 'requestId'), clientId: me }, include: { quotes: { where: { status: 'SENT' }, include: { artisan: { select: { userId: true } } } } } });
  if (!found) throw new AppError(404, 'REQUEST_NOT_FOUND', 'Demande introuvable.');
  if (found.status !== 'OPEN') throw new AppError(409, 'REQUEST_NOT_OPEN', 'Une demande confiée à un artisan ne s’annule pas : signalez un problème sur le travail.');
  await prisma.$transaction([
    prisma.serviceRequest.update({ where: { id: found.id }, data: { status: 'CANCELLED' } }),
    prisma.serviceQuote.updateMany({ where: { requestId: found.id, status: 'SENT' }, data: { status: 'DECLINED' } }),
  ]);
  await notify(found.quotes.map((q) => q.artisan.userId), { kind: 'REQUEST_CANCELLED', title: 'Demande annulée', body: `${found.trade} : le client a annulé sa demande.`, entity: 'ServiceRequest', entityId: found.id }, me);
  response.status(204).end();
}));

// The craftsman's side -----------------------------------------------------

servicesRouter.get('/inbox', asyncHandler(async (request, response) => {
  const artisan = await myArtisan(request);
  const [open, quotes] = await Promise.all([
    prisma.serviceRequest.findMany({
      where: { status: 'OPEN', trade: { in: artisan.trades }, clientId: { not: artisan.userId }, quotes: { none: { artisanId: artisan.id } } },
      orderBy: [{ when: 'asc' }, { createdAt: 'desc' }],
      take: 100,
    }),
    prisma.serviceQuote.findMany({ where: { artisanId: artisan.id }, include: { request: true, job: true }, orderBy: { createdAt: 'desc' }, take: 100 }),
  ]);
  const near = open.filter((r) => !r.city || r.city.toLowerCase() === artisan.city.toLowerCase());
  response.json({ data: { requests: await Promise.all(near.map(async (r) => ({ ...r, photoUrls: await mediaUrls(r.photoKeys) }))), quotes } });
}));

servicesRouter.post('/requests/:requestId/quotes', asyncHandler(async (request, response) => {
  const artisan = await myArtisan(request);
  const input = z.object({ price: amount, availableAt: date.optional(), note: optionalText(1000) }).parse(request.body);
  const found = await prisma.serviceRequest.findUnique({ where: { id: param(request, 'requestId') } });
  if (!found || !artisan.trades.includes(found.trade)) throw new AppError(404, 'REQUEST_NOT_FOUND', 'Demande introuvable.');
  if (found.clientId === artisan.userId) throw new AppError(400, 'OWN_REQUEST', 'Vous ne pouvez pas répondre à votre propre demande.');
  if (found.status !== 'OPEN') throw new AppError(409, 'REQUEST_NOT_OPEN', 'Cette demande n’attend plus de devis.');
  const quote = await prisma.serviceQuote.create({ data: { requestId: found.id, artisanId: artisan.id, ...input } });
  await notify([found.clientId], { kind: 'QUOTE_RECEIVED', title: 'Nouveau devis', body: `${artisan.businessName} : ${fcfa(quote.price)} pour ${found.trade}.`, entity: 'ServiceRequest', entityId: found.id });
  response.status(201).json({ data: quote });
}));

servicesRouter.post('/quotes/:quoteId/withdraw', asyncHandler(async (request, response) => {
  const artisan = await myArtisan(request);
  const { count } = await prisma.serviceQuote.updateMany({ where: { id: param(request, 'quoteId'), artisanId: artisan.id, status: 'SENT' }, data: { status: 'WITHDRAWN' } });
  if (!count) throw new AppError(409, 'QUOTE_NOT_OPEN', 'Ce devis ne peut plus être retiré.');
  response.status(204).end();
}));

/** The client accepts a quote: the others are declined and the amount goes into escrow. */
servicesRouter.post('/quotes/:quoteId/accept', asyncHandler(async (request, response) => {
  const me = userId(request);
  const quote = await prisma.serviceQuote.findUnique({ where: { id: param(request, 'quoteId') }, include: { request: true, artisan: true } });
  if (!quote || quote.request.clientId !== me) throw new AppError(404, 'QUOTE_NOT_FOUND', 'Devis introuvable.');
  if (quote.status !== 'SENT' || quote.request.status !== 'OPEN') throw new AppError(409, 'QUOTE_NOT_OPEN', 'Ce devis n’est plus disponible.');
  const declined = await prisma.serviceQuote.findMany({ where: { requestId: quote.requestId, status: 'SENT', id: { not: quote.id } }, include: { artisan: { select: { userId: true } } } });
  const job = await prisma.$transaction(async (tx) => {
    const taken = await tx.serviceRequest.updateMany({ where: { id: quote.requestId, status: 'OPEN' }, data: { status: 'ASSIGNED' } });
    if (!taken.count) throw new AppError(409, 'QUOTE_NOT_OPEN', 'Ce devis n’est plus disponible.');
    await tx.serviceQuote.update({ where: { id: quote.id }, data: { status: 'ACCEPTED' } });
    await tx.serviceQuote.updateMany({ where: { requestId: quote.requestId, status: 'SENT', id: { not: quote.id } }, data: { status: 'DECLINED' } });
    return tx.serviceJob.create({ data: { requestId: quote.requestId, quoteId: quote.id, artisanId: quote.artisanId, clientId: me, amount: quote.price } });
  });
  await notify([quote.artisan.userId], { kind: 'QUOTE_ACCEPTED', title: 'Devis accepté', body: `${quote.request.trade} : ${fcfa(quote.price)} mis de côté pour vous. Le client vous attend.`, entity: 'ServiceJob', entityId: job.id });
  await notify(declined.map((q) => q.artisan.userId), { kind: 'QUOTE_DECLINED', title: 'Devis non retenu', body: `${quote.request.trade} : le client a choisi un autre artisan.`, entity: 'ServiceRequest', entityId: quote.requestId });
  response.status(201).json({ data: job });
}));

// Jobs ---------------------------------------------------------------------

async function jobOf(request: Request) {
  const me = userId(request);
  const job = await prisma.serviceJob.findUnique({
    where: { id: param(request, 'jobId') },
    include: { request: true, artisan: { select: { id: true, userId: true, businessName: true, phone: true, rating: true } }, client: { select: { id: true, name: true, phone: true } }, review: true },
  });
  if (!job || (job.clientId !== me && job.artisan.userId !== me)) throw new AppError(404, 'JOB_NOT_FOUND', 'Travail introuvable.');
  return { job, me, asClient: job.clientId === me };
}

servicesRouter.get('/jobs', asyncHandler(async (request, response) => {
  const me = userId(request);
  const artisan = await prisma.artisanProfile.findUnique({ where: { userId: me }, select: { id: true } });
  const jobs = await prisma.serviceJob.findMany({
    where: { OR: [{ clientId: me }, ...(artisan ? [{ artisanId: artisan.id }] : [])] },
    include: { request: { select: { id: true, trade: true, description: true, placeLabel: true, when: true } }, artisan: { select: { id: true, businessName: true } }, client: { select: { id: true, name: true } }, review: { select: { stars: true } } },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  });
  response.json({ data: jobs.map((j) => ({ ...j, asClient: j.clientId === me })) });
}));

servicesRouter.get('/jobs/:jobId', asyncHandler(async (request, response) => {
  const { job, asClient } = await jobOf(request);
  // Once the job is agreed, each side can call the other.
  response.json({ data: { ...job, asClient, photoUrls: await mediaUrls(job.request.photoKeys) } });
}));

const ARTISAN_STEPS: Partial<Record<JobStatus, JobStatus[]>> = { EN_ROUTE: ['ESCROWED'], IN_PROGRESS: ['ESCROWED', 'EN_ROUTE'], DONE: ['IN_PROGRESS', 'EN_ROUTE', 'ESCROWED'] };

servicesRouter.post('/jobs/:jobId/status', asyncHandler(async (request, response) => {
  const { job, asClient } = await jobOf(request);
  if (asClient) throw new AppError(403, 'ARTISAN_ONLY', 'C’est l’artisan qui fait avancer le travail.');
  const input = z.object({ status: z.enum(['EN_ROUTE', 'IN_PROGRESS', 'DONE']) }).parse(request.body);
  if (!ARTISAN_STEPS[input.status]?.includes(job.status)) throw new AppError(409, 'JOB_STEP_INVALID', 'Cette étape ne suit pas l’état actuel du travail.');
  const updated = await prisma.serviceJob.update({ where: { id: job.id }, data: { status: input.status, ...(input.status === 'IN_PROGRESS' ? { startedAt: new Date() } : {}), ...(input.status === 'DONE' ? { doneAt: new Date() } : {}) } });
  const says = { EN_ROUTE: 'est en route', IN_PROGRESS: 'a commencé le travail', DONE: 'a terminé : vérifiez puis confirmez pour libérer le paiement' } as const;
  await notify([job.clientId], { kind: `JOB_${input.status}`, title: job.request.trade, body: `${job.artisan.businessName} ${says[input.status]}.`, entity: 'ServiceJob', entityId: job.id });
  response.json({ data: updated });
}));

/** The client confirms the end: the escrowed money goes to the craftsman. */
servicesRouter.post('/jobs/:jobId/confirm', asyncHandler(async (request, response) => {
  const { job, asClient } = await jobOf(request);
  if (!asClient) throw new AppError(403, 'CLIENT_ONLY', 'C’est le client qui confirme la fin du travail.');
  if (!['DONE', 'DISPUTED'].includes(job.status)) throw new AppError(409, 'JOB_NOT_DONE', 'L’artisan n’a pas encore indiqué la fin du travail.');
  const [updated] = await prisma.$transaction([
    prisma.serviceJob.update({ where: { id: job.id }, data: { status: 'RELEASED', releasedAt: new Date() } }),
    prisma.serviceRequest.update({ where: { id: job.requestId }, data: { status: 'DONE' } }),
    prisma.artisanProfile.update({ where: { id: job.artisanId }, data: { jobsCount: { increment: 1 } } }),
  ]);
  await notify([job.artisan.userId], { kind: 'JOB_RELEASED', title: 'Paiement libéré', body: `${fcfa(job.amount)} pour ${job.request.trade}.`, entity: 'ServiceJob', entityId: job.id });
  response.json({ data: updated });
}));

servicesRouter.post('/jobs/:jobId/dispute', asyncHandler(async (request, response) => {
  const { job, asClient } = await jobOf(request);
  if (!asClient) throw new AppError(403, 'CLIENT_ONLY', 'C’est le client qui signale un problème.');
  const input = z.object({ note: text(5, 1500) }).parse(request.body);
  if (['RELEASED', 'REFUNDED', 'DISPUTED'].includes(job.status)) throw new AppError(409, 'JOB_CLOSED', 'Ce travail ne peut plus être contesté.');
  const updated = await prisma.serviceJob.update({ where: { id: job.id }, data: { status: 'DISPUTED', disputeNote: input.note } });
  await notify([job.artisan.userId], { kind: 'JOB_DISPUTED', title: 'Problème signalé', body: `${job.request.trade} : ${input.note}`, entity: 'ServiceJob', entityId: job.id });
  response.json({ data: updated });
}));

/** The craftsman gives the money back (the dispute ends in the client's favour). */
servicesRouter.post('/jobs/:jobId/refund', asyncHandler(async (request, response) => {
  const { job, asClient } = await jobOf(request);
  if (asClient) throw new AppError(403, 'ARTISAN_ONLY', 'C’est l’artisan qui rend le montant.');
  if (['RELEASED', 'REFUNDED'].includes(job.status)) throw new AppError(409, 'JOB_CLOSED', 'Ce travail est clos.');
  const [updated] = await prisma.$transaction([
    prisma.serviceJob.update({ where: { id: job.id }, data: { status: 'REFUNDED' } }),
    prisma.serviceRequest.update({ where: { id: job.requestId }, data: { status: 'CANCELLED' } }),
  ]);
  await notify([job.clientId], { kind: 'JOB_REFUNDED', title: 'Montant rendu', body: `${fcfa(job.amount)} vous reviennent pour ${job.request.trade}.`, entity: 'ServiceJob', entityId: job.id });
  response.json({ data: updated });
}));

servicesRouter.post('/jobs/:jobId/review', asyncHandler(async (request, response) => {
  const { job, me, asClient } = await jobOf(request);
  if (!asClient) throw new AppError(403, 'CLIENT_ONLY', 'C’est le client qui note l’artisan.');
  if (job.status !== 'RELEASED') throw new AppError(409, 'JOB_NOT_RELEASED', 'Notez l’artisan une fois le travail confirmé.');
  if (job.review) throw new AppError(409, 'ALREADY_REVIEWED', 'Vous avez déjà noté ce travail.');
  const input = z.object({ stars: z.number().int().min(1).max(5), tags: z.array(text(2, 40)).max(8).default([]), comment: optionalText(1500), photoKey: keyIn(userPrefix(me)).optional() }).parse(request.body);
  const review = await prisma.$transaction(async (tx) => {
    const created = await tx.artisanReview.create({ data: { jobId: job.id, artisanId: job.artisanId, authorId: me, ...input } });
    const stats = await tx.artisanReview.aggregate({ where: { artisanId: job.artisanId }, _avg: { stars: true }, _count: true });
    await tx.artisanProfile.update({ where: { id: job.artisanId }, data: { rating: Math.round((stats._avg.stars ?? 0) * 10) / 10, reviewsCount: stats._count } });
    return created;
  });
  await notify([job.artisan.userId], { kind: 'REVIEW_RECEIVED', title: 'Nouvel avis', body: `${input.stars} sur 5 pour ${job.request.trade}.`, entity: 'ServiceJob', entityId: job.id });
  response.status(201).json({ data: { ...review, photoUrl: await mediaUrl(review.photoKey) } });
}));

/** What the craftsman earned, and what waits in escrow. */
servicesRouter.get('/earnings', asyncHandler(async (request, response) => {
  const artisan = await myArtisan(request);
  const { from, to } = monthRange(currentPeriod());
  const [waiting, released, month] = await Promise.all([
    prisma.serviceJob.aggregate({ where: { artisanId: artisan.id, status: { in: ['ESCROWED', 'EN_ROUTE', 'IN_PROGRESS', 'DONE', 'DISPUTED'] } }, _sum: { amount: true }, _count: true }),
    prisma.serviceJob.aggregate({ where: { artisanId: artisan.id, status: 'RELEASED' }, _sum: { amount: true }, _count: true }),
    prisma.serviceJob.aggregate({ where: { artisanId: artisan.id, status: 'RELEASED', releasedAt: { gte: from, lt: to } }, _sum: { amount: true }, _count: true }),
  ]);
  response.json({
    data: {
      inEscrow: { amount: waiting._sum.amount ?? 0, jobs: waiting._count },
      released: { amount: released._sum.amount ?? 0, jobs: released._count },
      thisMonth: { amount: month._sum.amount ?? 0, jobs: month._count },
      rating: artisan.rating,
      reviewsCount: artisan.reviewsCount,
    },
  });
}));
