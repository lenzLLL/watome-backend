import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { nextCursor, optionalText, page, text, userId } from '../../common/http.js';
import { mediaUrl } from '../../lib/storage.js';
import { progressOf } from '../projects/router.js';

/** The signed-in person: profile, every space they belong to, notifications. */
export const meRouter = Router();
meRouter.use(requireAuth);

export const PROFILES = ['BUILDER', 'SITE_MANAGER', 'COMPANY', 'SITE_CHIEF', 'EXPERT', 'LANDLORD', 'TENANT', 'SEEKER', 'ARTISAN'] as const;

const profileSelect = { id: true, name: true, email: true, phone: true, photoUrl: true, city: true, profiles: true, createdAt: true } as const;

meRouter.get('/', asyncHandler(async (request, response) => {
  const user = await prisma.user.findUnique({ where: { id: userId(request) }, select: { ...profileSelect, artisanProfile: { select: { id: true, businessName: true } } } });
  if (!user) throw new AppError(401, 'USER_NOT_FOUND', 'Compte Watome introuvable.');
  response.setHeader('Cache-Control', 'no-store');
  response.json({ data: user });
}));

meRouter.patch('/', asyncHandler(async (request, response) => {
  const input = z.object({ name: text(2, 80), city: optionalText(80), profiles: z.array(z.enum(PROFILES)).min(1).max(PROFILES.length).transform((v) => [...new Set(v)]) }).partial().parse(request.body);
  const user = await prisma.user.update({ where: { id: userId(request) }, data: input, select: profileSelect });
  response.json({ data: user });
}));

/**
 * Deletes the account, as the stores require. What the person wrote on shared sites
 * (expenses, reports) stays for the others, under « Compte supprimé ».
 */
meRouter.delete('/', asyncHandler(async (request, response) => {
  const me = userId(request);
  await prisma.$transaction([
    prisma.membership.updateMany({ where: { userId: me }, data: { active: false } }),
    prisma.orgMember.updateMany({ where: { userId: me }, data: { active: false } }),
    prisma.listing.deleteMany({ where: { ownerId: me } }),
    prisma.savedSearch.deleteMany({ where: { userId: me } }),
    prisma.listingFavorite.deleteMany({ where: { userId: me } }),
    prisma.notification.deleteMany({ where: { userId: me } }),
    prisma.artisanProfile.updateMany({ where: { userId: me }, data: { available: false, phone: null, businessName: 'Compte supprimé', bio: null, photoKeys: [] } }),
    prisma.lease.updateMany({ where: { tenantUserId: me }, data: { tenantUserId: null } }),
    prisma.user.update({ where: { id: me }, data: { firebaseUid: `deleted:${me}`, email: null, phone: null, name: 'Compte supprimé', photoUrl: null, city: null, profiles: [] } }),
  ]);
  response.status(204).end();
}));

/** Every space of the person, for « Mes espaces » and the blocks « Aussi sur Watome ». */
meRouter.get('/spaces', asyncHandler(async (request, response) => {
  const me = userId(request);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: me }, select: { email: true, phone: true } });
  const [projects, organisations, properties, tenancies, listings, artisan, requests, invitations] = await Promise.all([
    prisma.membership.findMany({ where: { userId: me, active: true }, include: { project: { include: { stages: { select: { progress: true } } } } }, orderBy: { project: { updatedAt: 'desc' } } }),
    prisma.orgMember.findMany({ where: { userId: me, active: true }, include: { organisation: true } }),
    prisma.propertyMember.findMany({ where: { userId: me }, include: { property: { include: { _count: { select: { units: true } } } } } }),
    prisma.lease.findMany({ where: { tenantUserId: me, active: true }, include: { unit: { include: { property: { select: { id: true, name: true, placeLabel: true } } } } } }),
    prisma.listing.groupBy({ by: ['status'], where: { ownerId: me }, _count: true }),
    prisma.artisanProfile.findUnique({ where: { userId: me }, select: { id: true, businessName: true, trades: true, rating: true, available: true } }),
    prisma.serviceRequest.count({ where: { clientId: me, status: { in: ['OPEN', 'ASSIGNED'] } } }),
    pendingInvitations(user.email, user.phone).then((rows) => rows.length),
  ]);
  response.json({
    data: {
      projects: await Promise.all(projects.map(async ({ role, project }) => ({ id: project.id, name: project.name, placeLabel: project.placeLabel, status: project.status, role, progress: progressOf(project.stages), coverUrl: await mediaUrl(project.coverKey) }))),
      organisations: organisations.map(({ role, organisation }) => ({ id: organisation.id, name: organisation.name, kind: organisation.kind, role })),
      properties: properties.map(({ role, sharePct, property }) => ({ id: property.id, name: property.name, kind: property.kind, placeLabel: property.placeLabel, role, sharePct, units: property._count.units })),
      tenancies: tenancies.map((l) => ({ leaseId: l.id, rent: l.rent, dueDay: l.dueDay, unit: { id: l.unit.id, code: l.unit.code, name: l.unit.name }, property: l.unit.property })),
      listings: { total: listings.reduce((sum, g) => sum + g._count, 0), online: listings.find((g) => g.status === 'ONLINE')?._count ?? 0 },
      artisan,
      serviceRequests: requests,
      invitations,
    },
  });
}));

function pendingInvitations(email: string | null, phone: string | null) {
  if (!email && !phone) return Promise.resolve([]);
  return prisma.invitation.findMany({
    where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() }, OR: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])] },
    include: { project: { select: { id: true, name: true } }, organisation: { select: { id: true, name: true } }, unit: { select: { id: true, name: true, property: { select: { name: true } } } }, invitedBy: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'desc' },
  });
}

/** Invitations sent to the person's number or e-mail, waiting for an answer. */
meRouter.get('/invitations', asyncHandler(async (request, response) => {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId(request) }, select: { email: true, phone: true } });
  response.json({ data: await pendingInvitations(user.email, user.phone) });
}));

// Notifications ------------------------------------------------------------

meRouter.get('/notifications', asyncHandler(async (request, response) => {
  const paging = page(request, 30);
  const unread = request.query.unread === '1';
  const rows = await prisma.notification.findMany({ where: { userId: userId(request), ...(unread ? { readAt: null } : {}) }, include: { project: { select: { id: true, name: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...paging });
  response.json({ data: rows, nextCursor: nextCursor(rows, paging.take) });
}));

/** The number on the bell. */
meRouter.get('/notifications/count', asyncHandler(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.json({ data: { unread: await prisma.notification.count({ where: { userId: userId(request), readAt: null } }) } });
}));

meRouter.post('/notifications/read', asyncHandler(async (request, response) => {
  const input = z.object({ ids: z.array(z.string().min(1)).max(500).optional() }).parse(request.body ?? {});
  const { count } = await prisma.notification.updateMany({ where: { userId: userId(request), readAt: null, ...(input.ids ? { id: { in: input.ids } } : {}) }, data: { readAt: new Date() } });
  response.json({ data: { read: count } });
}));
