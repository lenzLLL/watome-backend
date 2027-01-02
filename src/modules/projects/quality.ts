import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { date, keyIn, optionalText, param, projectPrefix, text } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { mediaUrl } from '../../lib/storage.js';
import { notify, notifyRoles } from '../notifications/service.js';
import { FIELD_ROLES, FOLLOWERS, MANAGERS, requireRole, SITE_ROLES } from './access.js';

/** Quality checks (a list of points to verify) and reserves (what must be fixed). */
export const qualityRouter = Router({ mergeParams: true });

const person = { select: { id: true, name: true } } as const;

async function checkView<T extends { items: { photoKey: string | null }[] }>(check: T) {
  return { ...check, items: await Promise.all(check.items.map(async (i) => ({ ...i, photoUrl: await mediaUrl(i.photoKey) }))) };
}

qualityRouter.get('/checks', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const status = z.enum(['PLANNED', 'DONE']).optional().parse(request.query.status || undefined);
  const checks = await prisma.qualityCheck.findMany({ where: { projectId: m.projectId, ...(status ? { status } : {}) }, include: { items: { orderBy: { position: 'asc' } } }, orderBy: [{ status: 'asc' }, { scheduledAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }] });
  response.json({ data: await Promise.all(checks.map(checkView)) });
}));

qualityRouter.post('/checks', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ title: text(2, 160), stage: optionalText(120), scheduledAt: date.optional(), items: z.array(text(2, 200)).min(1).max(60) }).parse(request.body);
  const check = await prisma.qualityCheck.create({
    data: { projectId: m.projectId, title: input.title, stage: input.stage ?? null, scheduledAt: input.scheduledAt ?? null, createdById: m.userId, items: { create: input.items.map((label, i) => ({ label, position: i + 1 })) } },
    include: { items: { orderBy: { position: 'asc' } } },
  });
  await audit(m.projectId, m.userId, 'CHECK_PLANNED', 'QualityCheck', check.id, { title: check.title });
  response.status(201).json({ data: await checkView(check) });
}));

async function checkOf(projectId: string, checkId: string) {
  const check = await prisma.qualityCheck.findFirst({ where: { id: checkId, projectId }, include: { items: { orderBy: { position: 'asc' } } } });
  if (!check) throw new AppError(404, 'CHECK_NOT_FOUND', 'Contrôle introuvable.');
  return check;
}

qualityRouter.patch('/checks/:checkId/items', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ items: z.array(z.object({ position: z.number().int().positive(), result: z.enum(['PENDING', 'OK', 'KO']), note: optionalText(500), photoKey: keyIn(projectPrefix(m.projectId)).optional() })).min(1).max(60) }).parse(request.body);
  const check = await checkOf(m.projectId, param(request, 'checkId'));
  if (check.status === 'DONE') throw new AppError(409, 'CHECK_DONE', 'Ce contrôle est terminé.');
  const positions = new Set(check.items.map((i) => i.position));
  if (input.items.some((i) => !positions.has(i.position))) throw new AppError(400, 'ITEM_NOT_FOUND', 'Un des points n’existe pas dans ce contrôle.');
  await prisma.$transaction(input.items.map((i) => prisma.qualityCheckItem.update({
    where: { checkId_position: { checkId: check.id, position: i.position } },
    data: { result: i.result, note: i.note ?? null, ...(i.photoKey ? { photoKey: i.photoKey } : {}) },
  })));
  response.json({ data: await checkView(await checkOf(m.projectId, check.id)) });
}));

/** Closing a check turns each failed point into a reserve to fix. */
qualityRouter.post('/checks/:checkId/complete', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const check = await checkOf(m.projectId, param(request, 'checkId'));
  if (check.status === 'DONE') throw new AppError(409, 'CHECK_DONE', 'Ce contrôle est terminé.');
  if (check.items.some((i) => i.result === 'PENDING')) throw new AppError(409, 'ITEMS_PENDING', 'Vérifiez tous les points avant de terminer le contrôle.');
  const failed = check.items.filter((i) => i.result === 'KO');
  await prisma.$transaction([
    prisma.qualityCheck.update({ where: { id: check.id }, data: { status: 'DONE', doneById: m.userId, doneAt: new Date() } }),
    ...failed.map((i) => prisma.reserve.create({ data: { projectId: m.projectId, title: `${check.title} : ${i.label}`, detail: i.note, location: check.stage, photoKey: i.photoKey, severity: 1, reportedById: m.userId } })),
  ]);
  await audit(m.projectId, m.userId, 'CHECK_DONE', 'QualityCheck', check.id, { failed: failed.length });
  await notifyRoles(m.projectId, [...SITE_ROLES, 'GUEST'], {
    kind: 'CHECK_DONE',
    title: 'Contrôle terminé',
    body: failed.length ? `${check.title} : ${failed.length} point${failed.length > 1 ? 's' : ''} à reprendre.` : `${check.title} : tout est conforme.`,
    entity: 'QualityCheck',
    entityId: check.id,
  }, m.userId);
  response.json({ data: await checkView(await checkOf(m.projectId, check.id)) });
}));

// Reserves -----------------------------------------------------------------

const reserveStatus = z.enum(['OPEN', 'IN_PROGRESS', 'LIFTED']);

async function reserveView<T extends { photoKey: string | null }>(reserve: T) {
  return { ...reserve, photoUrl: await mediaUrl(reserve.photoKey) };
}

qualityRouter.get('/reserves', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const status = reserveStatus.optional().parse(request.query.status || undefined);
  const reserves = await prisma.reserve.findMany({ where: { projectId: m.projectId, ...(status ? { status } : {}) }, include: { reportedBy: person }, orderBy: [{ status: 'asc' }, { severity: 'desc' }, { createdAt: 'desc' }] });
  response.json({ data: await Promise.all(reserves.map(reserveView)) });
}));

qualityRouter.post('/reserves', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ title: text(2, 200), detail: optionalText(1500), location: optionalText(120), severity: z.number().int().min(0).max(2).default(1), photoKey: keyIn(projectPrefix(m.projectId)).optional() }).parse(request.body);
  const reserve = await prisma.reserve.create({ data: { projectId: m.projectId, reportedById: m.userId, ...input }, include: { reportedBy: person } });
  await audit(m.projectId, m.userId, 'RESERVE_OPENED', 'Reserve', reserve.id, { title: reserve.title, severity: reserve.severity });
  await notifyRoles(m.projectId, SITE_ROLES, { kind: 'RESERVE_OPENED', title: reserve.severity === 2 ? 'Réserve bloquante' : 'Nouvelle réserve', body: reserve.title, entity: 'Reserve', entityId: reserve.id }, m.userId);
  response.status(201).json({ data: await reserveView(reserve) });
}));

qualityRouter.patch('/reserves/:reserveId', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ status: reserveStatus, note: optionalText(500) }).parse(request.body);
  const reserve = await prisma.reserve.findFirst({ where: { id: param(request, 'reserveId'), projectId: m.projectId } });
  if (!reserve) throw new AppError(404, 'RESERVE_NOT_FOUND', 'Réserve introuvable.');
  // The site fixes it; the person who raised it (or the expert, or a manager) lifts it.
  const checks = reserve.reportedById === m.userId || m.role === 'EXPERT' || MANAGERS.includes(m.role);
  if (input.status !== 'IN_PROGRESS' && !checks) throw new AppError(403, 'ROLE_FORBIDDEN', 'La levée de la réserve revient à la personne qui l’a signalée.');
  if (input.status === 'IN_PROGRESS' && !SITE_ROLES.includes(m.role)) throw new AppError(403, 'ROLE_FORBIDDEN', 'Votre rôle ne permet pas cette action.');
  const lifted = input.status === 'LIFTED';
  const updated = await prisma.reserve.update({ where: { id: reserve.id }, data: { status: input.status, liftedById: lifted ? m.userId : null, liftedAt: lifted ? new Date() : null }, include: { reportedBy: person } });
  await audit(m.projectId, m.userId, `RESERVE_${input.status}`, 'Reserve', reserve.id, input.note ? { note: input.note } : undefined);
  await notify([reserve.reportedById], { kind: `RESERVE_${input.status}`, title: lifted ? 'Réserve levée' : input.status === 'IN_PROGRESS' ? 'Réserve en reprise' : 'Réserve rouverte', body: `${reserve.title}${input.note ? ` : ${input.note}` : ''}`, projectId: m.projectId, entity: 'Reserve', entityId: reserve.id }, m.userId);
  response.json({ data: await reserveView(updated) });
}));
