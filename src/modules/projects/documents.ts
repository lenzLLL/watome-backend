import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { keyIn, optionalText, param, projectPrefix, text } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { mediaUrl, storage } from '../../lib/storage.js';
import { notify, notifyRoles } from '../notifications/service.js';
import { canSeeMoney, FIELD_ROLES, FOLLOWERS, hasExpert, member, requireReviewer, requireRole, SITE_ROLES } from './access.js';

/** Plans, contracts, permits and reports, with their versions. A new plan waits for the expert. */
export const documentsRouter = Router({ mergeParams: true });

const category = z.enum(['PLAN', 'CONTRACT', 'PERMIT', 'REPORT', 'OTHER']);
const person = { select: { id: true, name: true } } as const;

/** Contracts carry the amounts agreed: only for those who see the money. */
function hidden(m: Parameters<typeof canSeeMoney>[0], documentCategory: string) {
  return documentCategory === 'CONTRACT' && !canSeeMoney(m);
}

async function storedSize(key: string) {
  const size = await storage().size(key);
  if (size === null) throw new AppError(400, 'FILE_MISSING', 'Le fichier n’est pas arrivé : envoyez-le à nouveau.');
  return size;
}

async function versionView<T extends { key: string }>(version: T) {
  return { ...version, url: await mediaUrl(version.key) };
}

documentsRouter.get('/documents', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const wanted = category.optional().parse(request.query.category || undefined);
  const noContracts = !canSeeMoney(m);
  if (wanted === 'CONTRACT' && noContracts) return void response.json({ data: [] });
  const documents = await prisma.document.findMany({
    where: { projectId: m.projectId, ...(wanted ? { category: wanted } : noContracts ? { category: { not: 'CONTRACT' } } : {}) },
    include: { versions: { orderBy: { number: 'desc' }, take: 1, include: { author: person } } },
    orderBy: { updatedAt: 'desc' },
  });
  const data = await Promise.all(documents.map(async ({ versions, ...d }) => ({ ...d, latest: versions[0] ? await versionView(versions[0]) : null })));
  response.json({ data });
}));

documentsRouter.post('/documents', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ title: text(2, 160), category: category.default('PLAN'), key: keyIn(projectPrefix(m.projectId)), fileName: text(1, 180), note: optionalText(1000) }).parse(request.body);
  const sizeBytes = await storedSize(input.key);
  // A plan is checked by the site's expert, when there is one.
  const review = input.category === 'PLAN' && (await hasExpert(m.projectId)) ? 'PENDING' : 'APPROVED';
  const document = await prisma.document.create({
    data: { projectId: m.projectId, title: input.title, category: input.category, createdById: m.userId, versions: { create: { number: 1, key: input.key, fileName: input.fileName, sizeBytes, note: input.note ?? null, authorId: m.userId, reviewStatus: review } } },
    include: { versions: { include: { author: person } } },
  });
  await audit(m.projectId, m.userId, 'DOCUMENT_ADDED', 'Document', document.id, { title: document.title, category: document.category });
  if (review === 'PENDING') await notifyRoles(m.projectId, ['EXPERT'], { kind: 'PLAN_TO_REVIEW', title: 'Plan à vérifier', body: document.title, entity: 'Document', entityId: document.id }, m.userId);
  const { versions, ...rest } = document;
  response.status(201).json({ data: { ...rest, latest: versions[0] ? await versionView(versions[0]) : null } });
}));

async function documentOf(request: Parameters<typeof member>[0]) {
  const m = requireRole(request, FOLLOWERS);
  const document = await prisma.document.findFirst({ where: { id: param(request, 'documentId'), projectId: m.projectId } });
  if (!document || hidden(m, document.category)) throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Document introuvable.');
  return { m, document };
}

documentsRouter.get('/documents/:documentId', asyncHandler(async (request, response) => {
  const { document } = await documentOf(request);
  const versions = await prisma.documentVersion.findMany({ where: { documentId: document.id }, include: { author: person }, orderBy: { number: 'desc' } });
  response.json({ data: { ...document, versions: await Promise.all(versions.map(versionView)) } });
}));

documentsRouter.post('/documents/:documentId/versions', asyncHandler(async (request, response) => {
  const { m, document } = await documentOf(request);
  requireRole(request, FIELD_ROLES);
  const input = z.object({ key: keyIn(projectPrefix(m.projectId)), fileName: text(1, 180), note: optionalText(1000) }).parse(request.body);
  const sizeBytes = await storedSize(input.key);
  const review = document.category === 'PLAN' && (await hasExpert(m.projectId)) ? 'PENDING' : 'APPROVED';
  const last = await prisma.documentVersion.findFirst({ where: { documentId: document.id }, orderBy: { number: 'desc' }, select: { number: true } });
  const version = await prisma.documentVersion.create({ data: { documentId: document.id, number: (last?.number ?? 0) + 1, key: input.key, fileName: input.fileName, sizeBytes, note: input.note ?? null, authorId: m.userId, reviewStatus: review }, include: { author: person } });
  await prisma.document.update({ where: { id: document.id }, data: { updatedAt: new Date() } });
  await audit(m.projectId, m.userId, 'DOCUMENT_VERSION_ADDED', 'Document', document.id, { number: version.number });
  if (review === 'PENDING') await notifyRoles(m.projectId, ['EXPERT'], { kind: 'PLAN_TO_REVIEW', title: 'Nouvelle version à vérifier', body: `${document.title}, version ${version.number}`, entity: 'Document', entityId: document.id }, m.userId);
  response.status(201).json({ data: await versionView(version) });
}));

documentsRouter.patch('/documents/:documentId/versions/:number/review', asyncHandler(async (request, response) => {
  const { document } = await documentOf(request);
  const m = await requireReviewer(request);
  const input = z.object({ decision: z.enum(['APPROVED', 'CHANGES_REQUESTED']), note: optionalText(1500) }).parse(request.body);
  if (input.decision === 'CHANGES_REQUESTED' && !input.note) throw new AppError(400, 'NOTE_REQUIRED', 'Expliquez les corrections attendues.');
  const number = z.coerce.number().int().positive().parse(param(request, 'number'));
  const version = await prisma.documentVersion.findUnique({ where: { documentId_number: { documentId: document.id, number } } });
  if (!version) throw new AppError(404, 'VERSION_NOT_FOUND', 'Version introuvable.');
  const updated = await prisma.documentVersion.update({ where: { id: version.id }, data: { reviewStatus: input.decision, reviewNote: input.note ?? null, reviewedById: m.userId, reviewedAt: new Date() }, include: { author: person } });
  await audit(m.projectId, m.userId, `DOCUMENT_${input.decision}`, 'Document', document.id, { number, ...(input.note ? { note: input.note } : {}) });
  const message = { kind: `PLAN_${input.decision}`, title: input.decision === 'APPROVED' ? 'Plan validé' : 'Corrections demandées', body: `${document.title}, version ${number}${input.note ? ` : ${input.note}` : ''}`, entity: 'Document', entityId: document.id };
  const site = await prisma.membership.findMany({ where: { projectId: m.projectId, active: true, role: { in: SITE_ROLES } }, select: { userId: true } });
  await notify([version.authorId, ...site.map((s) => s.userId)], { ...message, projectId: m.projectId }, m.userId);
  response.json({ data: await versionView(updated) });
}));
