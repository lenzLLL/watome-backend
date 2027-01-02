import { Router } from 'express';
import { z } from 'zod';
import type { Role } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { amountOrZero, email, keyIn, latitude, longitude, optionalText, param, phone, projectPrefix, text, userId } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { mediaUrl, newKey, storage } from '../../lib/storage.js';
import { notify, notifyRoles } from '../notifications/service.js';
import { canSeeMoney, FOLLOWERS, hasExpert, loadMember, MANAGERS, member, requireReviewer, requireRole, SITE_ROLES } from './access.js';
import { cashOf } from './cash.js';
import { workRouter } from './work.js';
import { moneyRouter } from './money.js';
import { teamRouter } from './team.js';
import { documentsRouter } from './documents.js';
import { qualityRouter } from './quality.js';
import { buildingRouter } from './building.js';
import { projectInvitationsRouter } from '../invitations/router.js';

export const projectsRouter = Router();
projectsRouter.use(requireAuth);

/** The usual steps of a house; the owner renames, adds or removes them. */
export const DEFAULT_STAGES = [
  'Implantation et terrassement',
  'Fondations',
  'Soubassement',
  'Élévation des murs',
  'Dalle et chaînage',
  'Charpente et toiture',
  'Électricité et plomberie',
  'Enduits',
  'Menuiseries',
  'Carrelage',
  'Peinture',
  'Finitions et remise des clés',
];

const editableRoles = ['ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT', 'EXPERT', 'WORKER', 'GUEST'] as const;

// No defaults here: a partial update must never reset what it does not send.
const projectFields = {
  name: text(2, 120),
  location: optionalText(180),
  placeLabel: optionalText(180),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
  description: optionalText(2000),
  budget: amountOrZero.optional(),
};

const createInput = z.object({
  ...projectFields,
  organisationId: z.string().min(1).optional(),
  stages: z.array(text(2, 120)).min(1).max(40).optional(),
});

export function progressOf(stages: { progress: number }[]) {
  return stages.length ? Math.round(stages.reduce((sum, s) => sum + s.progress, 0) / stages.length) : 0;
}

/** What the person may do on the site, so the app hides what is not theirs. */
function permissions(role: Role, financeAccess: boolean) {
  return {
    seeMoney: canSeeMoney({ role, financeAccess }),
    manage: MANAGERS.includes(role),
    runSite: SITE_ROLES.includes(role),
    invite: MANAGERS.includes(role),
  };
}

/** A project as a member sees it: the budget only for those who see the money. */
function projectView<T extends { budget: number }>(project: T, role: Role, financeAccess: boolean) {
  return { ...project, budget: canSeeMoney({ role, financeAccess }) ? project.budget : null };
}

projectsRouter.get('/', asyncHandler(async (request, response) => {
  const me = userId(request);
  const [memberships, unread] = await Promise.all([
    prisma.membership.findMany({
      where: { userId: me, active: true },
      include: { project: { include: { stages: { select: { name: true, position: true, progress: true, status: true }, orderBy: { position: 'asc' } } } } },
      orderBy: { project: { updatedAt: 'desc' } },
    }),
    prisma.notification.groupBy({ by: ['projectId'], where: { userId: me, readAt: null, projectId: { not: null } }, _count: true }),
  ]);
  const data = await Promise.all(memberships.map(async ({ role, financeAccess, project }) => {
    const { stages, ...rest } = project;
    const current = stages.find((s) => s.status !== 'DONE') ?? null;
    return {
      ...projectView(rest, role, financeAccess),
      role,
      progress: progressOf(stages),
      currentStage: current ? { name: current.name, position: current.position, progress: current.progress } : null,
      stageCount: stages.length,
      unread: unread.find((u) => u.projectId === project.id)?._count ?? 0,
      coverUrl: await mediaUrl(project.coverKey),
      permissions: permissions(role, financeAccess),
    };
  }));
  response.json({ data });
}));

projectsRouter.post('/', asyncHandler(async (request, response) => {
  const me = userId(request);
  const { stages, organisationId, ...input } = createInput.parse(request.body);
  let role: Role = 'OWNER';
  const team: { userId: string; role: Role }[] = [];
  if (organisationId) {
    const org = await prisma.orgMember.findUnique({ where: { organisationId_userId: { organisationId, userId: me } } });
    if (!org?.active || !['ADMIN', 'PROJECT_MANAGER'].includes(org.role)) throw new AppError(403, 'ORG_FORBIDDEN', 'Seuls l’administrateur et les chefs de projet créent les chantiers de l’entreprise.');
    role = org.role === 'ADMIN' ? 'ADMIN' : 'PROJECT_MANAGER';
    // The company's administrators and accountants follow each of its sites.
    const staff = await prisma.orgMember.findMany({ where: { organisationId, active: true, role: { in: ['ADMIN', 'ACCOUNTANT'] }, userId: { not: me } } });
    team.push(...staff.map((s) => ({ userId: s.userId, role: (s.role === 'ADMIN' ? 'ADMIN' : 'ACCOUNTANT') as Role })));
  }
  const project = await prisma.project.create({
    data: {
      ...input,
      budget: input.budget ?? 0,
      organisationId: organisationId ?? null,
      memberships: { create: [{ userId: me, role }, ...team] },
      stages: { create: (stages ?? DEFAULT_STAGES).map((name, i) => ({ name, position: i + 1 })) },
    },
  });
  await audit(project.id, me, 'PROJECT_CREATED', 'Project', project.id);
  response.status(201).json({ data: { ...project, role, progress: 0, coverUrl: null, permissions: permissions(role, false) } });
}));

projectsRouter.use('/:projectId', loadMember);

projectsRouter.get('/:projectId', asyncHandler(async (request, response) => {
  const m = member(request);
  const stages = await prisma.projectStage.findMany({ where: { projectId: m.projectId }, select: { progress: true } });
  response.json({ data: { ...projectView(m.project, m.role, m.financeAccess), role: m.role, progress: progressOf(stages), coverUrl: await mediaUrl(m.project.coverKey), permissions: permissions(m.role, m.financeAccess) } });
}));

projectsRouter.patch('/:projectId', asyncHandler(async (request, response) => {
  const m = requireRole(request, MANAGERS);
  const input = z.object({ ...projectFields, status: z.enum(['ACTIVE', 'DONE', 'ARCHIVED']), coverKey: keyIn(projectPrefix(m.projectId)).nullable() }).partial().parse(request.body);
  const project = await prisma.project.update({ where: { id: m.projectId }, data: input });
  await audit(m.projectId, m.userId, 'PROJECT_UPDATED', 'Project', m.projectId, { fields: Object.keys(input) });
  response.json({ data: projectView(project, m.role, m.financeAccess) });
}));

/** A signed link to send a photo or a document of this site. */
projectsRouter.post('/:projectId/uploads', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const input = z.object({
    fileName: text(1, 180),
    contentType: z.string().regex(/^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/, 'Photos (JPEG, PNG, WebP, HEIC) et PDF seulement.'),
    sizeBytes: z.number().int().positive().max(25 * 1024 * 1024, 'Le fichier dépasse 25 Mo.'),
  }).parse(request.body);
  const key = newKey(projectPrefix(m.projectId).slice(0, -1), input.fileName);
  const uploadUrl = await storage().presignPut(key, input.contentType, input.sizeBytes);
  response.status(201).json({ data: { key, uploadUrl, method: 'PUT', headers: { 'Content-Type': input.contentType } } });
}));

projectsRouter.get('/:projectId/dashboard', asyncHandler(async (request, response) => {
  const m = member(request);
  const projectId = m.projectId;
  const now = new Date();
  const [stages, tasks, lateTasks, lowStock, photos, reports, openReserves, plansToReview, unread] = await Promise.all([
    prisma.projectStage.findMany({ where: { projectId }, orderBy: { position: 'asc' } }),
    prisma.task.groupBy({ by: ['status'], where: { projectId }, _count: true }),
    prisma.task.count({ where: { projectId, status: { not: 'DONE' }, dueAt: { lt: now } } }),
    prisma.$queryRaw<{ id: string; name: string; quantity: number; unit: string; minStock: number }[]>`SELECT id, name, quantity, unit, "minStock" FROM "StockItem" WHERE "projectId" = ${projectId} AND quantity <= "minStock" ORDER BY quantity ASC LIMIT 10`,
    prisma.projectPhoto.findMany({ where: { projectId }, orderBy: { takenAt: 'desc' }, take: 6, include: { author: { select: { id: true, name: true } } } }),
    prisma.dailyReport.findMany({ where: { projectId }, take: 3, orderBy: { createdAt: 'desc' }, include: { author: { select: { id: true, name: true } } } }),
    prisma.reserve.count({ where: { projectId, status: { not: 'LIFTED' } } }),
    prisma.documentVersion.count({ where: { document: { projectId }, reviewStatus: 'PENDING' } }),
    prisma.notification.count({ where: { userId: m.userId, projectId, readAt: null } }),
  ]);
  const current = stages.find((s) => s.status !== 'DONE') ?? null;
  const data: Record<string, unknown> = {
    role: m.role,
    permissions: permissions(m.role, m.financeAccess),
    project: projectView(m.project, m.role, m.financeAccess),
    progress: progressOf(stages),
    currentStage: current ? { ...current, total: stages.length } : null,
    stages,
    tasks: { byStatus: tasks.map((t) => ({ status: t.status, count: t._count })), late: lateTasks },
    lowStock,
    latestPhotos: await Promise.all(photos.map(async (p) => ({ ...p, url: await mediaUrl(p.key) }))),
    latestReports: reports,
    openReserves,
    plansToReview,
    unreadNotifications: unread,
  };
  if (canSeeMoney(m)) data.money = await cashOf(projectId, m.project.budget);
  response.json({ data });
}));

// Members ------------------------------------------------------------------

projectsRouter.get('/:projectId/members', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const seeContacts = SITE_ROLES.includes(m.role);
  const memberships = await prisma.membership.findMany({ where: { projectId: m.projectId, active: true }, include: { user: { select: { id: true, name: true, email: true, phone: true, photoUrl: true } } }, orderBy: { createdAt: 'asc' } });
  response.json({
    data: memberships.map(({ user, role, financeAccess, createdAt }) => ({
      id: user.id,
      name: user.name,
      photoUrl: user.photoUrl,
      ...(seeContacts || user.id === m.userId ? { email: user.email, phone: user.phone } : {}),
      role,
      financeAccess,
      joinedAt: createdAt,
    })),
  });
}));

projectsRouter.post('/:projectId/members', asyncHandler(async (request, response) => {
  const m = requireRole(request, ['OWNER', 'ADMIN']);
  const input = z.object({ email: email.optional(), phone: phone.optional(), role: z.enum(editableRoles), financeAccess: z.boolean().default(false) })
    .refine((v) => v.email || v.phone, 'Indiquez un e-mail ou un numéro.')
    .parse(request.body);
  const user = await prisma.user.findFirst({ where: input.email ? { email: input.email } : { phone: input.phone! }, select: { id: true, name: true } });
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'Aucun compte Watome avec ce contact : envoyez-lui plutôt une invitation.');
  const existing = await prisma.membership.findUnique({ where: { projectId_userId: { projectId: m.projectId, userId: user.id } } });
  if (existing?.role === 'OWNER') throw new AppError(409, 'ALREADY_OWNER', 'Cette personne est le propriétaire du chantier.');
  const membership = await prisma.membership.upsert({
    where: { projectId_userId: { projectId: m.projectId, userId: user.id } },
    create: { projectId: m.projectId, userId: user.id, role: input.role, financeAccess: input.financeAccess },
    update: { role: input.role, active: true, financeAccess: input.financeAccess },
  });
  await audit(m.projectId, m.userId, 'MEMBER_ADDED', 'Membership', membership.id, { role: input.role });
  await notify([user.id], { kind: 'MEMBER_ADDED', title: 'Nouveau chantier', body: `Vous avez rejoint « ${m.project.name} ».`, projectId: m.projectId }, m.userId);
  response.status(201).json({ data: { id: user.id, name: user.name, role: membership.role, financeAccess: membership.financeAccess } });
}));

projectsRouter.patch('/:projectId/members/:userId', asyncHandler(async (request, response) => {
  const m = requireRole(request, ['OWNER', 'ADMIN']);
  const target = param(request, 'userId');
  const input = z.object({ role: z.enum(editableRoles).optional(), financeAccess: z.boolean().optional(), active: z.boolean().optional() }).parse(request.body);
  const current = await prisma.membership.findUnique({ where: { projectId_userId: { projectId: m.projectId, userId: target } } });
  if (!current) throw new AppError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable.');
  if (current.role === 'OWNER') throw new AppError(403, 'OWNER_PROTECTED', 'Le propriétaire du chantier ne peut pas être modifié.');
  const updated = await prisma.membership.update({ where: { id: current.id }, data: input });
  await audit(m.projectId, m.userId, input.active === false ? 'MEMBER_REMOVED' : 'MEMBER_UPDATED', 'Membership', current.id, input);
  response.json({ data: { id: target, role: updated.role, financeAccess: updated.financeAccess, active: updated.active } });
}));

// Stages -------------------------------------------------------------------

projectsRouter.get('/:projectId/stages', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  response.json({ data: await prisma.projectStage.findMany({ where: { projectId: m.projectId }, orderBy: { position: 'asc' } }) });
}));

projectsRouter.post('/:projectId/stages', asyncHandler(async (request, response) => {
  const m = requireRole(request, MANAGERS);
  const input = z.object({ name: text(2, 120) }).parse(request.body);
  const last = await prisma.projectStage.findFirst({ where: { projectId: m.projectId }, orderBy: { position: 'desc' }, select: { position: true } });
  const stage = await prisma.projectStage.create({ data: { projectId: m.projectId, name: input.name, position: (last?.position ?? 0) + 1 } });
  await audit(m.projectId, m.userId, 'STAGE_CREATED', 'ProjectStage', stage.id);
  response.status(201).json({ data: stage });
}));

async function stageOf(projectId: string, stageId: string) {
  const stage = await prisma.projectStage.findFirst({ where: { id: stageId, projectId } });
  if (!stage) throw new AppError(404, 'STAGE_NOT_FOUND', 'Étape introuvable.');
  return stage;
}

projectsRouter.patch('/:projectId/stages/:stageId', asyncHandler(async (request, response) => {
  const m = requireRole(request, MANAGERS);
  const input = z.object({ name: text(2, 120) }).parse(request.body);
  const stage = await stageOf(m.projectId, param(request, 'stageId'));
  response.json({ data: await prisma.projectStage.update({ where: { id: stage.id }, data: { name: input.name } }) });
}));

projectsRouter.delete('/:projectId/stages/:stageId', asyncHandler(async (request, response) => {
  const m = requireRole(request, MANAGERS);
  const stage = await stageOf(m.projectId, param(request, 'stageId'));
  if (stage.progress > 0) throw new AppError(409, 'STAGE_STARTED', 'Une étape commencée ne peut pas être supprimée.');
  await prisma.projectStage.delete({ where: { id: stage.id } });
  await audit(m.projectId, m.userId, 'STAGE_DELETED', 'ProjectStage', stage.id, { name: stage.name });
  response.status(204).end();
}));

projectsRouter.patch('/:projectId/stages/:stageId/progress', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object({ progress: z.number().int().min(0).max(100), note: optionalText(500) }).parse(request.body);
  const stage = await stageOf(m.projectId, param(request, 'stageId'));
  // With an expert on the site, a finished stage waits for the expert's validation.
  const expert = await hasExpert(m.projectId);
  const status = input.progress === 100 ? (expert && stage.planStatus !== 'APPROVED' ? 'REVIEW' : 'DONE') : input.progress > 0 ? 'IN_PROGRESS' : 'UPCOMING';
  const updated = await prisma.projectStage.update({ where: { id: stage.id }, data: { progress: input.progress, status } });
  await audit(m.projectId, m.userId, 'STAGE_PROGRESS_UPDATED', 'ProjectStage', stage.id, { progress: input.progress, ...(input.note ? { note: input.note } : {}) });
  const body = `${stage.name} : ${input.progress} %${input.note ? `, ${input.note}` : ''}`;
  await notifyRoles(m.projectId, ['OWNER', 'ADMIN', 'GUEST'], { kind: 'STAGE_PROGRESS', title: 'Avancement du chantier', body, entity: 'ProjectStage', entityId: stage.id }, m.userId);
  if (status === 'REVIEW') await notifyRoles(m.projectId, ['EXPERT'], { kind: 'STAGE_TO_REVIEW', title: 'Étape à valider', body: `${stage.name} est terminée : passez la contrôler.`, entity: 'ProjectStage', entityId: stage.id }, m.userId);
  response.json({ data: updated });
}));

projectsRouter.patch('/:projectId/stages/:stageId/review', asyncHandler(async (request, response) => {
  const m = await requireReviewer(request);
  const input = z.object({ decision: z.enum(['APPROVED', 'CHANGES_REQUESTED']), note: optionalText(1200) }).parse(request.body);
  if (input.decision === 'CHANGES_REQUESTED' && !input.note) throw new AppError(400, 'NOTE_REQUIRED', 'Expliquez ce qu’il faut reprendre.');
  const stage = await stageOf(m.projectId, param(request, 'stageId'));
  const approved = input.decision === 'APPROVED';
  const updated = await prisma.projectStage.update({
    where: { id: stage.id },
    data: {
      planStatus: input.decision,
      planNote: approved ? null : input.note ?? null,
      ...(approved && stage.status === 'REVIEW' ? { status: 'DONE' } : {}),
      ...(!approved && stage.status !== 'UPCOMING' ? { status: 'IN_PROGRESS', progress: Math.min(stage.progress, 90) } : {}),
    },
  });
  await audit(m.projectId, m.userId, approved ? 'STAGE_APPROVED' : 'STAGE_CHANGES_REQUESTED', 'ProjectStage', stage.id, input.note ? { note: input.note } : undefined);
  await notifyRoles(m.projectId, [...SITE_ROLES, 'GUEST'], { kind: approved ? 'STAGE_APPROVED' : 'STAGE_CHANGES_REQUESTED', title: approved ? 'Étape validée' : 'Reprise demandée', body: `${stage.name}${input.note ? ` : ${input.note}` : ''}`, entity: 'ProjectStage', entityId: stage.id }, m.userId);
  response.json({ data: updated });
}));

// Activity -----------------------------------------------------------------

const MONEY_ACTIONS = ['EXPENSE', 'FUNDS', 'FUND_REQUEST', 'INVOICE', 'PAYMENT', 'ORDER'];

projectsRouter.get('/:projectId/activity', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const seeMoney = canSeeMoney(m);
  const events = await prisma.auditEvent.findMany({
    where: { projectId: m.projectId, ...(seeMoney ? {} : { NOT: MONEY_ACTIONS.map((prefix) => ({ action: { startsWith: prefix } })) }) },
    include: { actor: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  response.json({ data: events });
}));

projectsRouter.use('/:projectId', workRouter, moneyRouter, teamRouter, documentsRouter, qualityRouter, buildingRouter, projectInvitationsRouter);
