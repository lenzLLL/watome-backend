import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { amount, amountOrZero, currentPeriod, date, email, keyIn, latitude, longitude, monthRange, optionalText, param, period, phone, text, userId, userPrefix } from '../../common/http.js';
import { mediaUrl } from '../../lib/storage.js';
import { fcfa, notify } from '../notifications/service.js';
import { createInvitation, newCode } from '../invitations/router.js';
import { KEEPERS, keeperIds, loadProperty, place, requirePlace, unitOf } from './access.js';
import { careRouter } from './care.js';

/** Buildings, houses and land the person owns, manages or rents. */
export const propertiesRouter = Router();
propertiesRouter.use(requireAuth);

const propertyFields = {
  name: text(2, 120),
  kind: z.enum(['BUILDING', 'HOUSE', 'LAND', 'SHOP']),
  placeLabel: optionalText(180),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
  description: optionalText(2000),
  estimatedValue: amount.optional(),
};
const unitFields = {
  code: text(1, 20),
  name: text(1, 80),
  level: optionalText(40),
  kind: z.enum(['APARTMENT', 'STUDIO', 'SHOP', 'HOUSE', 'ROOM']),
  rent: amountOrZero,
  charges: amountOrZero,
  surfaceM2: z.number().int().positive().max(1_000_000).optional(),
};
const unitInput = z.object({ ...unitFields, kind: unitFields.kind.default('APARTMENT'), rent: unitFields.rent.default(0), charges: unitFields.charges.default(0) });

/** The monthly rents of the active leases, created the first time a month is looked at. */
export async function ensureRents(propertyId: string, month: string) {
  const { from, to } = monthRange(month);
  const leases = await prisma.lease.findMany({ where: { active: true, unit: { propertyId }, startsAt: { lt: to }, OR: [{ endsAt: null }, { endsAt: { gte: from } }] } });
  if (!leases.length) return;
  await prisma.rentCharge.createMany({
    data: leases.map((l) => ({ leaseId: l.id, period: month, amount: l.rent, dueAt: new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), Math.min(Math.max(l.dueDay, 1), 28))) })),
    skipDuplicates: true,
  });
}

function rentState<T extends { status: string; dueAt: Date }>(rent: T) {
  return { ...rent, late: rent.status !== 'PAID' && rent.dueAt < new Date() };
}

propertiesRouter.get('/', asyncHandler(async (request, response) => {
  const me = userId(request);
  const month = currentPeriod();
  const [roles, leases] = await Promise.all([
    prisma.propertyMember.findMany({ where: { userId: me }, include: { property: true }, orderBy: { createdAt: 'asc' } }),
    prisma.lease.findMany({ where: { tenantUserId: me, active: true }, include: { unit: { include: { property: true } } } }),
  ]);
  const owned = await Promise.all(roles.map(async ({ role, sharePct, property }) => {
    await ensureRents(property.id, month);
    const [units, occupied, rents, repairs] = await Promise.all([
      prisma.unit.count({ where: { propertyId: property.id } }),
      prisma.unit.count({ where: { propertyId: property.id, leases: { some: { active: true } } } }),
      prisma.rentCharge.aggregate({ where: { period: month, lease: { unit: { propertyId: property.id } } }, _sum: { amount: true, paidAmount: true } }),
      prisma.maintenanceRequest.count({ where: { propertyId: property.id, status: { in: ['REPORTED', 'ASSIGNED', 'IN_PROGRESS'] } } }),
    ]);
    return { ...property, coverUrl: await mediaUrl(property.coverKey), role, sharePct, units, occupied, month: { period: month, expected: rents._sum.amount ?? 0, paid: rents._sum.paidAmount ?? 0 }, openRepairs: repairs };
  }));
  const rented = leases.map((l) => ({ id: l.unit.property.id, name: l.unit.property.name, kind: l.unit.property.kind, placeLabel: l.unit.property.placeLabel, role: 'TENANT', unit: { id: l.unit.id, code: l.unit.code, name: l.unit.name }, lease: { id: l.id, rent: l.rent, dueDay: l.dueDay } }));
  response.json({ data: [...owned, ...rented] });
}));

propertiesRouter.post('/', asyncHandler(async (request, response) => {
  const me = userId(request);
  const input = z.object({ ...propertyFields, kind: propertyFields.kind.default('BUILDING'), units: z.array(unitInput).max(200).default([]) }).parse(request.body);
  const { units, ...fields } = input;
  const property = await prisma.property.create({ data: { ...fields, createdById: me, members: { create: { userId: me, role: 'OWNER', sharePct: 100 } }, units: { create: units } }, include: { units: true } });
  response.status(201).json({ data: { ...property, role: 'OWNER' } });
}));

/** Keys handed over: the finished site becomes a property to manage, with its history. */
propertiesRouter.post('/from-project/:projectId', asyncHandler(async (request, response) => {
  const me = userId(request);
  const projectId = param(request, 'projectId');
  const owner = await prisma.membership.findUnique({ where: { projectId_userId: { projectId, userId: me } }, include: { project: true } });
  if (!owner?.active) throw new AppError(404, 'PROJECT_NOT_FOUND', 'Chantier introuvable.');
  if (owner.role !== 'OWNER') throw new AppError(403, 'ROLE_FORBIDDEN', 'Seul le propriétaire du chantier reçoit les clés.');
  const input = z.object({ kind: propertyFields.kind.default('HOUSE'), units: z.array(unitInput).max(200).default([]) }).parse(request.body ?? {});
  const p = owner.project;
  const property = await prisma.$transaction(async (tx) => {
    if (await tx.property.findUnique({ where: { projectId } })) throw new AppError(409, 'ALREADY_HANDED_OVER', 'Les clés de ce chantier ont déjà été remises.');
    const created = await tx.property.create({
      data: { name: p.name, kind: input.kind, placeLabel: p.placeLabel ?? p.location, latitude: p.latitude, longitude: p.longitude, description: p.description, coverKey: p.coverKey, projectId, createdById: me, members: { create: { userId: me, role: 'OWNER', sharePct: 100 } }, units: { create: input.units } },
      include: { units: true },
    });
    await tx.project.update({ where: { id: projectId }, data: { status: 'DONE' } });
    return created;
  });
  response.status(201).json({ data: { ...property, role: 'OWNER' } });
}));

propertiesRouter.use('/:propertyId', loadProperty);

propertiesRouter.get('/:propertyId', asyncHandler(async (request, response) => {
  const p = place(request);
  const month = currentPeriod();
  await ensureRents(p.property.id, month);
  const tenant = p.role === 'TENANT';
  const units = await prisma.unit.findMany({
    where: { propertyId: p.property.id, ...(tenant ? { id: { in: p.unitIds } } : {}) },
    include: { leases: { where: { active: true }, take: 1, include: { rents: { where: { period: month } } } } },
    orderBy: { code: 'asc' },
  });
  const { estimatedValue, valuedAt, ...property } = p.property;
  response.json({
    data: {
      ...property,
      ...(tenant ? {} : { estimatedValue, valuedAt }),
      coverUrl: await mediaUrl(p.property.coverKey),
      role: p.role,
      units: units.map(({ leases, ...u }) => {
        const lease = leases[0];
        const rent = lease?.rents[0];
        return { ...u, lease: lease ? { id: lease.id, tenantName: lease.tenantName, tenantPhone: tenant ? undefined : lease.tenantPhone, tenantLinked: !!lease.tenantUserId, rent: lease.rent, dueDay: lease.dueDay, startsAt: lease.startsAt, endsAt: lease.endsAt } : null, currentRent: rent ? rentState(rent) : null };
      }),
    },
  });
}));

propertiesRouter.patch('/:propertyId', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ ...propertyFields, coverKey: keyIn(userPrefix(p.userId)).nullable() }).partial().parse(request.body);
  response.json({ data: await prisma.property.update({ where: { id: p.property.id }, data: { ...input, ...(input.estimatedValue ? { valuedAt: new Date() } : {}) } }) });
}));

// Owners, co-owners and managers -------------------------------------------

propertiesRouter.get('/:propertyId/members', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const rows = await prisma.propertyMember.findMany({ where: { propertyId: p.property.id }, include: { user: { select: { id: true, name: true, phone: true, email: true, photoUrl: true } } }, orderBy: { createdAt: 'asc' } });
  response.json({ data: rows.map((r) => ({ ...r.user, role: r.role, sharePct: r.sharePct })) });
}));

async function assertShares(propertyId: string, changedUserId: string, sharePct: number | null | undefined) {
  if (sharePct === undefined || sharePct === null) return;
  const others = await prisma.propertyMember.aggregate({ where: { propertyId, userId: { not: changedUserId } }, _sum: { sharePct: true } });
  if ((others._sum.sharePct ?? 0) + sharePct > 100) throw new AppError(400, 'SHARES_OVER_100', 'Les parts des propriétaires dépassent 100 %. Réduisez d’abord une autre part.');
}

propertiesRouter.post('/:propertyId/members', asyncHandler(async (request, response) => {
  const p = requirePlace(request, ['OWNER']);
  const input = z.object({ email: email.optional(), phone: phone.optional(), role: z.enum(['CO_OWNER', 'MANAGER']), sharePct: z.number().int().min(1).max(99).optional() }).refine((v) => v.email || v.phone, 'Indiquez un e-mail ou un numéro.').parse(request.body);
  const user = await prisma.user.findFirst({ where: input.email ? { email: input.email } : { phone: input.phone! }, select: { id: true, name: true } });
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'Aucun compte Watome avec ce contact.');
  await assertShares(p.property.id, user.id, input.sharePct);
  const row = await prisma.propertyMember.upsert({ where: { propertyId_userId: { propertyId: p.property.id, userId: user.id } }, create: { propertyId: p.property.id, userId: user.id, role: input.role, sharePct: input.sharePct ?? null }, update: { role: input.role, sharePct: input.sharePct ?? null } });
  await notify([user.id], { kind: 'PROPERTY_SHARED', title: 'Nouveau bien', body: `Vous avez accès à ${p.property.name}.`, entity: 'Property', entityId: p.property.id }, p.userId);
  response.status(201).json({ data: { id: user.id, name: user.name, role: row.role, sharePct: row.sharePct } });
}));

propertiesRouter.patch('/:propertyId/members/:userId', asyncHandler(async (request, response) => {
  const p = requirePlace(request, ['OWNER']);
  const target = param(request, 'userId');
  const input = z.object({ role: z.enum(['CO_OWNER', 'MANAGER']).optional(), sharePct: z.number().int().min(0).max(100).nullable().optional() }).parse(request.body);
  const row = await prisma.propertyMember.findUnique({ where: { propertyId_userId: { propertyId: p.property.id, userId: target } } });
  if (!row) throw new AppError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable.');
  if (row.role === 'OWNER' && input.role) throw new AppError(403, 'OWNER_PROTECTED', 'Le propriétaire principal garde son rôle.');
  await assertShares(p.property.id, target, input.sharePct);
  response.json({ data: await prisma.propertyMember.update({ where: { id: row.id }, data: input }) });
}));

propertiesRouter.delete('/:propertyId/members/:userId', asyncHandler(async (request, response) => {
  const p = requirePlace(request, ['OWNER']);
  const { count } = await prisma.propertyMember.deleteMany({ where: { propertyId: p.property.id, userId: param(request, 'userId'), role: { not: 'OWNER' } } });
  if (!count) throw new AppError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable.');
  response.status(204).end();
}));

// Units and leases ---------------------------------------------------------

propertiesRouter.post('/:propertyId/units', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = unitInput.parse(request.body);
  response.status(201).json({ data: await prisma.unit.create({ data: { propertyId: p.property.id, ...input } }) });
}));

propertiesRouter.patch('/:propertyId/units/:unitId', asyncHandler(async (request, response) => {
  requirePlace(request, KEEPERS);
  const unit = await unitOf(request, param(request, 'unitId'));
  const input = z.object(unitFields).partial().parse(request.body);
  response.json({ data: await prisma.unit.update({ where: { id: unit.id }, data: input }) });
}));

propertiesRouter.get('/:propertyId/leases', asyncHandler(async (request, response) => {
  const p = place(request);
  const leases = await prisma.lease.findMany({ where: { unit: { propertyId: p.property.id }, ...(p.role === 'TENANT' ? { id: { in: p.leaseIds } } : {}) }, include: { unit: { select: { id: true, code: true, name: true } } }, orderBy: [{ active: 'desc' }, { startsAt: 'desc' }] });
  response.json({ data: leases.map((l) => (p.role === 'TENANT' ? { ...l, tenantPhone: undefined } : l)) });
}));

propertiesRouter.post('/:propertyId/units/:unitId/leases', asyncHandler(async (request, response) => {
  requirePlace(request, KEEPERS);
  const unit = await unitOf(request, param(request, 'unitId'));
  const input = z.object({ tenantName: text(2, 120), tenantPhone: phone.optional(), startsAt: date, endsAt: date.optional(), rent: amount.optional(), deposit: amountOrZero.default(0), dueDay: z.number().int().min(1).max(28).default(5) }).parse(request.body);
  if (input.endsAt && input.endsAt <= input.startsAt) throw new AppError(400, 'DATES_INVALID', 'La fin du bail doit suivre son début.');
  if (await prisma.lease.count({ where: { unitId: unit.id, active: true } })) throw new AppError(409, 'UNIT_OCCUPIED', 'Ce logement a déjà un bail en cours : terminez-le d’abord.');
  const rent = input.rent ?? unit.rent;
  if (!rent) throw new AppError(400, 'RENT_REQUIRED', 'Indiquez le montant du loyer.');
  const lease = await prisma.lease.create({ data: { unitId: unit.id, tenantName: input.tenantName, tenantPhone: input.tenantPhone ?? null, startsAt: input.startsAt, endsAt: input.endsAt ?? null, rent, deposit: input.deposit, dueDay: input.dueDay } });
  response.status(201).json({ data: lease });
}));

async function leaseOf(propertyId: string, leaseId: string) {
  const lease = await prisma.lease.findFirst({ where: { id: leaseId, unit: { propertyId } }, include: { unit: true } });
  if (!lease) throw new AppError(404, 'LEASE_NOT_FOUND', 'Bail introuvable.');
  return lease;
}

propertiesRouter.post('/:propertyId/leases/:leaseId/end', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const lease = await leaseOf(p.property.id, param(request, 'leaseId'));
  const input = z.object({ endsAt: date.optional() }).parse(request.body ?? {});
  response.json({ data: await prisma.lease.update({ where: { id: lease.id }, data: { active: false, endsAt: input.endsAt ?? new Date() } }) });
}));

/** A code for the tenant: once accepted, they see their rents, receipts and can report a repair. */
propertiesRouter.post('/:propertyId/leases/:leaseId/invite', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const lease = await leaseOf(p.property.id, param(request, 'leaseId'));
  if (!lease.active) throw new AppError(409, 'LEASE_ENDED', 'Ce bail est terminé.');
  const invitation = await createInvitation({ kind: 'TENANCY', role: 'TENANT', invitedById: p.userId, unitId: lease.unitId, ...(lease.tenantPhone ? { phone: lease.tenantPhone } : {}) });
  response.status(201).json({ data: invitation });
}));

// Rents and receipts -------------------------------------------------------

propertiesRouter.get('/:propertyId/rents', asyncHandler(async (request, response) => {
  const p = place(request);
  const month = period.optional().parse(request.query.period || undefined) ?? currentPeriod();
  await ensureRents(p.property.id, month);
  const where: Prisma.RentChargeWhereInput = { lease: { unit: { propertyId: p.property.id }, ...(p.role === 'TENANT' ? { id: { in: p.leaseIds } } : {}) }, ...(request.query.period || p.role !== 'TENANT' ? { period: month } : {}) };
  const rents = await prisma.rentCharge.findMany({ where, include: { lease: { select: { id: true, tenantName: true, unit: { select: { id: true, code: true, name: true } } } } }, orderBy: [{ period: 'desc' }, { dueAt: 'asc' }], take: 300 });
  const data = rents.map(rentState);
  response.json({ data, totals: { period: month, expected: data.reduce((s, r) => s + r.amount, 0), paid: data.reduce((s, r) => s + r.paidAmount, 0), late: data.filter((r) => r.late).length } });
}));

async function rentOf(propertyId: string, rentId: string) {
  const rent = await prisma.rentCharge.findFirst({ where: { id: rentId, lease: { unit: { propertyId } } }, include: { lease: { include: { unit: true } } } });
  if (!rent) throw new AppError(404, 'RENT_NOT_FOUND', 'Loyer introuvable.');
  return rent;
}

propertiesRouter.post('/:propertyId/rents/:rentId/payments', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ amount, means: text(2, 40), paidAt: date.optional() }).parse(request.body);
  const rent = await rentOf(p.property.id, param(request, 'rentId'));
  const paidAmount = rent.paidAmount + input.amount;
  if (paidAmount > rent.amount) throw new AppError(400, 'OVERPAID', `Il reste ${fcfa(rent.amount - rent.paidAmount)} à payer sur ce loyer.`);
  const paid = paidAmount === rent.amount;
  const updated = await prisma.rentCharge.update({
    where: { id: rent.id },
    data: { paidAmount, status: paid ? 'PAID' : 'PARTIAL', means: input.means, paidAt: input.paidAt ?? new Date(), ...(paid ? { receiptNumber: `Q-${rent.period.replace('-', '')}-${newCode().slice(0, 6)}` } : {}) },
  });
  await notify([rent.lease.tenantUserId], { kind: paid ? 'RENT_PAID' : 'RENT_PARTIAL', title: paid ? 'Quittance disponible' : 'Paiement enregistré', body: `${rent.lease.unit.name}, loyer ${rent.period} : ${fcfa(paidAmount)} sur ${fcfa(rent.amount)}.`, entity: 'RentCharge', entityId: rent.id }, p.userId);
  response.json({ data: rentState(updated) });
}));

/** A reminder for the tenant, and the text to send by WhatsApp or SMS. */
propertiesRouter.post('/:propertyId/rents/:rentId/remind', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const rent = await rentOf(p.property.id, param(request, 'rentId'));
  if (rent.status === 'PAID') throw new AppError(409, 'RENT_PAID', 'Ce loyer est déjà payé.');
  await prisma.rentCharge.update({ where: { id: rent.id }, data: { reminderAt: new Date() } });
  const left = fcfa(rent.amount - rent.paidAmount);
  const message = `Bonjour ${rent.lease.tenantName}, le loyer de ${rent.period} pour ${rent.lease.unit.name} (${p.property.name}) reste à régler : ${left}. Merci.`;
  await notify([rent.lease.tenantUserId], { kind: 'RENT_REMINDER', title: 'Rappel de loyer', body: message, entity: 'RentCharge', entityId: rent.id }, p.userId);
  response.json({ data: { message, phone: rent.lease.tenantPhone } });
}));

propertiesRouter.get('/:propertyId/rents/:rentId/receipt', asyncHandler(async (request, response) => {
  const p = place(request);
  const rent = await rentOf(p.property.id, param(request, 'rentId'));
  if (p.role === 'TENANT' && !p.leaseIds.includes(rent.leaseId)) throw new AppError(404, 'RENT_NOT_FOUND', 'Loyer introuvable.');
  if (rent.status !== 'PAID' || !rent.receiptNumber) throw new AppError(409, 'RENT_NOT_PAID', 'La quittance est disponible une fois le loyer payé en entier.');
  const owner = await prisma.propertyMember.findFirst({ where: { propertyId: p.property.id, role: 'OWNER' }, include: { user: { select: { name: true } } } });
  response.json({ data: { number: rent.receiptNumber, period: rent.period, amount: rent.amount, paidAt: rent.paidAt, means: rent.means, tenant: rent.lease.tenantName, unit: { code: rent.lease.unit.code, name: rent.lease.unit.name }, property: { name: p.property.name, placeLabel: p.property.placeLabel }, landlord: owner?.user.name ?? null } });
}));

// Inspections (état des lieux) ---------------------------------------------

const roomState = z.object({ name: text(1, 80), state: z.number().int().min(0).max(2), note: optionalText(500), photoKeys: z.array(z.string()).max(10).default([]) });

propertiesRouter.get('/:propertyId/units/:unitId/inspections', asyncHandler(async (request, response) => {
  const unit = await unitOf(request, param(request, 'unitId'));
  response.json({ data: await prisma.inspection.findMany({ where: { unitId: unit.id }, orderBy: { date: 'desc' } }) });
}));

propertiesRouter.post('/:propertyId/units/:unitId/inspections', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const unit = await unitOf(request, param(request, 'unitId'));
  const photo = keyIn(userPrefix(p.userId));
  const input = z.object({ kind: z.enum(['ENTRY', 'EXIT']), date, rooms: z.array(roomState.extend({ photoKeys: z.array(photo).max(10).default([]) })).min(1).max(40), note: optionalText(1500) }).parse(request.body);
  const inspection = await prisma.inspection.create({ data: { unitId: unit.id, kind: input.kind, date: input.date, rooms: input.rooms, note: input.note ?? null, createdById: p.userId } });
  const lease = await prisma.lease.findFirst({ where: { unitId: unit.id, active: true } });
  await notify([lease?.tenantUserId], { kind: 'INSPECTION_TO_SIGN', title: 'État des lieux à signer', body: `${unit.name} : ${input.kind === 'ENTRY' ? 'entrée' : 'sortie'} du ${input.date.toISOString().slice(0, 10)}.`, entity: 'Inspection', entityId: inspection.id }, p.userId);
  response.status(201).json({ data: inspection });
}));

propertiesRouter.post('/:propertyId/inspections/:inspectionId/sign', asyncHandler(async (request, response) => {
  const p = requirePlace(request, ['TENANT']);
  const inspection = await prisma.inspection.findFirst({ where: { id: param(request, 'inspectionId'), unitId: { in: p.unitIds } } });
  if (!inspection) throw new AppError(404, 'INSPECTION_NOT_FOUND', 'État des lieux introuvable.');
  if (inspection.tenantSignedAt) throw new AppError(409, 'ALREADY_SIGNED', 'Vous avez déjà signé cet état des lieux.');
  const signed = await prisma.inspection.update({ where: { id: inspection.id }, data: { tenantSignedAt: new Date() } });
  await notify(await keeperIds(p.property.id), { kind: 'INSPECTION_SIGNED', title: 'État des lieux signé', body: `${p.property.name} : le locataire a signé.`, entity: 'Inspection', entityId: inspection.id }, p.userId);
  response.json({ data: signed });
}));

propertiesRouter.use('/:propertyId', careRouter);

