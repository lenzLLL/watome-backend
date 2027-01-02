import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { amount, amountOrZero, date, keyIn, optionalText, param, text, userPrefix } from '../../common/http.js';
import { mediaUrl, mediaUrls } from '../../lib/storage.js';
import { fcfa, notify } from '../notifications/service.js';
import { openServiceRequest, TRADE_NAMES } from '../services/service.js';
import { KEEPERS, keeperIds, OWNERS, place, requirePlace, unitOf } from './access.js';

/** Equipment, repairs, meters, co-owners' decisions, taxes, defects and preventive care. */
export const careRouter = Router({ mergeParams: true });

const DAY = 86_400_000;
const addDays = (from: Date, days: number) => new Date(from.getTime() + days * DAY);

// Equipment ----------------------------------------------------------------

const equipmentFields = { name: text(2, 120), kind: text(2, 60), brand: optionalText(60), unitId: z.string().min(1).nullable().optional(), installedAt: date.optional(), serviceEveryDays: z.number().int().min(1).max(3650).optional(), lastServiceAt: date.optional(), note: optionalText(500) };

function nextService(every: number | null | undefined, last: Date | null | undefined) {
  return every && last ? addDays(last, every) : null;
}

careRouter.get('/equipment', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  response.json({ data: await prisma.equipment.findMany({ where: { propertyId: p.property.id }, orderBy: [{ nextServiceAt: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }] }) });
}));

careRouter.post('/equipment', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object(equipmentFields).parse(request.body);
  if (input.unitId) await unitOf(request, input.unitId);
  const equipment = await prisma.equipment.create({ data: { propertyId: p.property.id, ...input, nextServiceAt: nextService(input.serviceEveryDays, input.lastServiceAt ?? input.installedAt) } });
  response.status(201).json({ data: equipment });
}));

async function equipmentOf(propertyId: string, id: string) {
  const equipment = await prisma.equipment.findFirst({ where: { id, propertyId } });
  if (!equipment) throw new AppError(404, 'EQUIPMENT_NOT_FOUND', 'Équipement introuvable.');
  return equipment;
}

careRouter.patch('/equipment/:equipmentId', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const equipment = await equipmentOf(p.property.id, param(request, 'equipmentId'));
  const input = z.object(equipmentFields).partial().parse(request.body);
  if (input.unitId) await unitOf(request, input.unitId);
  const every = input.serviceEveryDays ?? equipment.serviceEveryDays;
  const last = input.lastServiceAt ?? equipment.lastServiceAt ?? input.installedAt ?? equipment.installedAt;
  response.json({ data: await prisma.equipment.update({ where: { id: equipment.id }, data: { ...input, nextServiceAt: nextService(every, last) } }) });
}));

careRouter.post('/equipment/:equipmentId/serviced', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const equipment = await equipmentOf(p.property.id, param(request, 'equipmentId'));
  const input = z.object({ at: date.optional() }).parse(request.body ?? {});
  const at = input.at ?? new Date();
  response.json({ data: await prisma.equipment.update({ where: { id: equipment.id }, data: { lastServiceAt: at, nextServiceAt: nextService(equipment.serviceEveryDays, at) } }) });
}));

// Repairs ------------------------------------------------------------------

const repairStatus = z.enum(['REPORTED', 'ASSIGNED', 'IN_PROGRESS', 'DONE', 'CANCELLED']);

async function repairView<T extends { photoKeys: string[] }>(repair: T) {
  return { ...repair, photoUrls: await mediaUrls(repair.photoKeys) };
}

careRouter.get('/maintenance', asyncHandler(async (request, response) => {
  const p = place(request);
  const status = repairStatus.optional().parse(request.query.status || undefined);
  const rows = await prisma.maintenanceRequest.findMany({
    where: { propertyId: p.property.id, ...(status ? { status } : {}), ...(p.role === 'TENANT' ? { OR: [{ reportedById: p.userId }, { unitId: { in: p.unitIds } }] } : {}) },
    include: { unit: { select: { id: true, code: true, name: true } }, equipment: { select: { id: true, name: true } }, reportedBy: { select: { id: true, name: true } } },
    orderBy: [{ urgent: 'desc' }, { createdAt: 'desc' }],
    take: 200,
  });
  response.json({ data: await Promise.all(rows.map(repairView)) });
}));

careRouter.post('/maintenance', asyncHandler(async (request, response) => {
  const p = place(request);
  const input = z.object({ title: text(2, 160), detail: optionalText(1500), urgent: z.boolean().default(false), unitId: z.string().min(1).optional(), equipmentId: z.string().min(1).optional(), photoKeys: z.array(keyIn(userPrefix(p.userId))).max(10).default([]) }).parse(request.body);
  // A tenant reports for their own home.
  const unitId = p.role === 'TENANT' ? (input.unitId && p.unitIds.includes(input.unitId) ? input.unitId : p.unitIds[0]) : input.unitId;
  if (unitId) await unitOf(request, unitId);
  if (input.equipmentId) await equipmentOf(p.property.id, input.equipmentId);
  const repair = await prisma.maintenanceRequest.create({ data: { propertyId: p.property.id, reportedById: p.userId, title: input.title, detail: input.detail ?? null, urgent: input.urgent, unitId: unitId ?? null, equipmentId: input.equipmentId ?? null, photoKeys: input.photoKeys } });
  await notify(await keeperIds(p.property.id), { kind: 'REPAIR_REPORTED', title: input.urgent ? 'Panne urgente' : 'Panne signalée', body: `${p.property.name} : ${repair.title}`, entity: 'MaintenanceRequest', entityId: repair.id }, p.userId);
  response.status(201).json({ data: await repairView(repair) });
}));

async function repairOf(propertyId: string, id: string) {
  const repair = await prisma.maintenanceRequest.findFirst({ where: { id, propertyId } });
  if (!repair) throw new AppError(404, 'REPAIR_NOT_FOUND', 'Intervention introuvable.');
  return repair;
}

careRouter.patch('/maintenance/:repairId', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const repair = await repairOf(p.property.id, param(request, 'repairId'));
  const input = z.object({ status: repairStatus.optional(), assignee: optionalText(120), cost: amountOrZero.optional() }).parse(request.body);
  const updated = await prisma.maintenanceRequest.update({ where: { id: repair.id }, data: { ...input, ...(input.status === 'DONE' ? { doneAt: new Date() } : {}) } });
  if (input.status && input.status !== repair.status) {
    const labels = { REPORTED: 'signalée', ASSIGNED: 'confiée à un artisan', IN_PROGRESS: 'en cours', DONE: 'réparée', CANCELLED: 'annulée' } as const;
    await notify([repair.reportedById], { kind: `REPAIR_${input.status}`, title: 'Suivi de votre demande', body: `${repair.title} : ${labels[input.status]}.`, entity: 'MaintenanceRequest', entityId: repair.id }, p.userId);
  }
  response.json({ data: await repairView(updated) });
}));

/** Asks the craftsmen of a trade to quote for this repair. */
careRouter.post('/maintenance/:repairId/service-request', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const repair = await repairOf(p.property.id, param(request, 'repairId'));
  if (repair.serviceRequestId) throw new AppError(409, 'ALREADY_REQUESTED', 'Les artisans ont déjà été sollicités pour cette panne.');
  const input = z.object({ trade: z.enum(TRADE_NAMES), when: z.enum(['URGENT', 'TODAY', 'WEEK', 'DATE']).default(repair.urgent ? 'URGENT' : 'WEEK'), city: optionalText(80) }).parse(request.body);
  const created = await openServiceRequest(p.userId, {
    trade: input.trade,
    description: [repair.title, repair.detail].filter(Boolean).join(' : '),
    placeLabel: p.property.placeLabel ?? p.property.name,
    photoKeys: repair.photoKeys,
    city: input.city ?? null,
    latitude: p.property.latitude,
    longitude: p.property.longitude,
    when: input.when,
    propertyId: p.property.id,
    unitId: repair.unitId,
  });
  await prisma.maintenanceRequest.update({ where: { id: repair.id }, data: { serviceRequestId: created.id, status: repair.status === 'REPORTED' ? 'ASSIGNED' : repair.status } });
  response.status(201).json({ data: created });
}));

// Meters -------------------------------------------------------------------

careRouter.get('/units/:unitId/meters', asyncHandler(async (request, response) => {
  const unit = await unitOf(request, param(request, 'unitId'));
  const kind = z.enum(['ELECTRICITY', 'WATER']).optional().parse(request.query.kind || undefined);
  const rows = await prisma.meterReading.findMany({ where: { unitId: unit.id, ...(kind ? { kind } : {}) }, orderBy: { readAt: 'desc' }, take: 120 });
  const data = await Promise.all(rows.map(async (r) => {
    const previous = rows.find((o) => o.kind === r.kind && o.readAt < r.readAt);
    return { ...r, photoUrl: await mediaUrl(r.photoKey), used: previous ? Math.round((r.value - previous.value) * 100) / 100 : null };
  }));
  response.json({ data });
}));

careRouter.post('/units/:unitId/meters', asyncHandler(async (request, response) => {
  const p = place(request);
  const unit = await unitOf(request, param(request, 'unitId'));
  const input = z.object({ kind: z.enum(['ELECTRICITY', 'WATER']), value: z.number().nonnegative().max(1e9), readAt: date.optional(), photoKey: keyIn(userPrefix(p.userId)).optional(), amount: amountOrZero.optional() }).parse(request.body);
  const previous = await prisma.meterReading.findFirst({ where: { unitId: unit.id, kind: input.kind }, orderBy: { readAt: 'desc' } });
  if (previous && input.value < previous.value) throw new AppError(400, 'READING_LOWER', `Le dernier relevé était ${previous.value} : vérifiez le compteur.`);
  const reading = await prisma.meterReading.create({ data: { unitId: unit.id, kind: input.kind, value: input.value, readAt: input.readAt ?? new Date(), photoKey: input.photoKey ?? null, amount: input.amount ?? null, recordedById: p.userId } });
  response.status(201).json({ data: { ...reading, used: previous ? Math.round((reading.value - previous.value) * 100) / 100 : null } });
}));

// Co-owners' decisions -----------------------------------------------------

/** Each owner weighs their share; without shares, one owner one vote. More than half decides. */
async function tally(propertyId: string, decisionId: string) {
  const [owners, votes] = await Promise.all([
    prisma.propertyMember.findMany({ where: { propertyId, role: { in: ['OWNER', 'CO_OWNER'] } } }),
    prisma.decisionVote.findMany({ where: { decisionId } }),
  ]);
  const shared = owners.some((o) => o.sharePct);
  const weight = (userId: string) => {
    const owner = owners.find((o) => o.userId === userId);
    if (!owner) return 0;
    return shared ? (owner.sharePct ?? 0) : 100 / owners.length;
  };
  const sum = (choice: 'FOR' | 'AGAINST') => votes.filter((v) => v.choice === choice).reduce((s, v) => s + weight(v.userId), 0);
  return { for: Math.round(sum('FOR')), against: Math.round(sum('AGAINST')), voters: votes.length, owners: owners.length };
}

careRouter.get('/decisions', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const rows = await prisma.decision.findMany({ where: { propertyId: p.property.id }, include: { votes: { select: { userId: true, choice: true } } }, orderBy: { createdAt: 'desc' } });
  const data = await Promise.all(rows.map(async (d) => ({ ...d, myVote: d.votes.find((v) => v.userId === p.userId)?.choice ?? null, tally: await tally(p.property.id, d.id) })));
  response.json({ data });
}));

careRouter.post('/decisions', asyncHandler(async (request, response) => {
  const p = requirePlace(request, OWNERS);
  const input = z.object({ title: text(2, 160), detail: optionalText(2000), amount: amount.optional(), closesAt: date.optional() }).parse(request.body);
  const decision = await prisma.decision.create({ data: { propertyId: p.property.id, createdById: p.userId, ...input } });
  const owners = await prisma.propertyMember.findMany({ where: { propertyId: p.property.id, role: { in: ['OWNER', 'CO_OWNER'] } }, select: { userId: true } });
  await notify(owners.map((o) => o.userId), { kind: 'DECISION_OPENED', title: 'Décision à voter', body: `${p.property.name} : ${decision.title}${decision.amount ? `, ${fcfa(decision.amount)}` : ''}`, entity: 'Decision', entityId: decision.id }, p.userId);
  response.status(201).json({ data: decision });
}));

careRouter.post('/decisions/:decisionId/votes', asyncHandler(async (request, response) => {
  const p = requirePlace(request, OWNERS);
  const input = z.object({ choice: z.enum(['FOR', 'AGAINST']) }).parse(request.body);
  const decision = await prisma.decision.findFirst({ where: { id: param(request, 'decisionId'), propertyId: p.property.id } });
  if (!decision) throw new AppError(404, 'DECISION_NOT_FOUND', 'Décision introuvable.');
  if (decision.status !== 'OPEN' || (decision.closesAt && decision.closesAt < new Date())) throw new AppError(409, 'VOTE_CLOSED', 'Le vote est clos.');
  await prisma.decisionVote.upsert({ where: { decisionId_userId: { decisionId: decision.id, userId: p.userId } }, create: { decisionId: decision.id, userId: p.userId, choice: input.choice }, update: { choice: input.choice } });
  const result = await tally(p.property.id, decision.id);
  const status = result.for > 50 ? 'APPROVED' : result.against >= 50 ? 'REJECTED' : 'OPEN';
  const updated = status === 'OPEN' ? decision : await prisma.decision.update({ where: { id: decision.id }, data: { status } });
  if (status !== 'OPEN') {
    const owners = await prisma.propertyMember.findMany({ where: { propertyId: p.property.id, role: { in: ['OWNER', 'CO_OWNER'] } }, select: { userId: true } });
    await notify(owners.map((o) => o.userId), { kind: `DECISION_${status}`, title: status === 'APPROVED' ? 'Décision adoptée' : 'Décision rejetée', body: `${p.property.name} : ${decision.title} (${result.for} % pour).`, entity: 'Decision', entityId: decision.id });
  }
  response.json({ data: { ...updated, myVote: input.choice, tally: result } });
}));

// Taxes --------------------------------------------------------------------

careRouter.get('/taxes', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  response.json({ data: await prisma.taxPayment.findMany({ where: { propertyId: p.property.id }, orderBy: [{ year: 'desc' }, { kind: 'asc' }] }) });
}));

careRouter.post('/taxes', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ kind: text(2, 60), year: z.number().int().min(2000).max(2100), amount, dueAt: date.optional() }).parse(request.body);
  response.status(201).json({ data: await prisma.taxPayment.create({ data: { propertyId: p.property.id, ...input } }) });
}));

careRouter.post('/taxes/:taxId/paid', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ paidAt: date.optional(), reference: optionalText(80) }).parse(request.body ?? {});
  const tax = await prisma.taxPayment.findFirst({ where: { id: param(request, 'taxId'), propertyId: p.property.id } });
  if (!tax) throw new AppError(404, 'TAX_NOT_FOUND', 'Impôt introuvable.');
  response.json({ data: await prisma.taxPayment.update({ where: { id: tax.id }, data: { paidAt: input.paidAt ?? new Date(), reference: input.reference ?? tax.reference } }) });
}));

// Defects of the building --------------------------------------------------

careRouter.get('/issues', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const rows = await prisma.propertyIssue.findMany({ where: { propertyId: p.property.id }, orderBy: [{ status: 'asc' }, { severity: 'desc' }, { createdAt: 'desc' }] });
  response.json({ data: await Promise.all(rows.map(async (i) => ({ ...i, photoUrl: await mediaUrl(i.photoKey) }))) });
}));

careRouter.post('/issues', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ title: text(2, 160), detail: optionalText(1500), severity: z.number().int().min(0).max(2).default(1), photoKey: keyIn(userPrefix(p.userId)).optional() }).parse(request.body);
  response.status(201).json({ data: await prisma.propertyIssue.create({ data: { propertyId: p.property.id, createdById: p.userId, ...input } }) });
}));

careRouter.patch('/issues/:issueId', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ status: z.enum(['OPEN', 'PLANNED', 'FIXED']) }).parse(request.body);
  const { count } = await prisma.propertyIssue.updateMany({ where: { id: param(request, 'issueId'), propertyId: p.property.id }, data: input });
  if (!count) throw new AppError(404, 'ISSUE_NOT_FOUND', 'Défaut introuvable.');
  response.json({ data: await prisma.propertyIssue.findUniqueOrThrow({ where: { id: param(request, 'issueId') } }) });
}));

// Preventive care ----------------------------------------------------------

careRouter.get('/preventive', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const rows = await prisma.preventiveTask.findMany({ where: { propertyId: p.property.id }, include: { equipment: { select: { id: true, name: true } } }, orderBy: { nextAt: 'asc' } });
  const now = new Date();
  response.json({ data: rows.map((t) => ({ ...t, late: t.nextAt < now })) });
}));

careRouter.post('/preventive', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ title: text(2, 160), everyDays: z.number().int().min(1).max(3650), nextAt: date, equipmentId: z.string().min(1).optional(), cost: amountOrZero.optional() }).parse(request.body);
  if (input.equipmentId) await equipmentOf(p.property.id, input.equipmentId);
  response.status(201).json({ data: await prisma.preventiveTask.create({ data: { propertyId: p.property.id, ...input } }) });
}));

careRouter.post('/preventive/:taskId/done', asyncHandler(async (request, response) => {
  const p = requirePlace(request, KEEPERS);
  const input = z.object({ at: date.optional() }).parse(request.body ?? {});
  const task = await prisma.preventiveTask.findFirst({ where: { id: param(request, 'taskId'), propertyId: p.property.id } });
  if (!task) throw new AppError(404, 'TASK_NOT_FOUND', 'Entretien introuvable.');
  const at = input.at ?? new Date();
  response.json({ data: await prisma.preventiveTask.update({ where: { id: task.id }, data: { lastDoneAt: at, nextAt: addDays(at, task.everyDays) } }) });
}));
