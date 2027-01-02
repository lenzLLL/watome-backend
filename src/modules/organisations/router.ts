import { Router, type Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import { email, optionalText, param, phone, text, userId } from '../../common/http.js';
import { createInvitation } from '../invitations/router.js';
import { progressOf } from '../projects/router.js';

/** A company or an expert firm: its people, and the sites it runs. */
export const organisationsRouter = Router();
organisationsRouter.use(requireAuth);

const orgRole = z.enum(['ADMIN', 'PROJECT_MANAGER', 'ACCOUNTANT', 'MEMBER']);

async function orgMember(request: Request, admin = false) {
  const found = await prisma.orgMember.findUnique({ where: { organisationId_userId: { organisationId: param(request, 'orgId'), userId: userId(request) } }, include: { organisation: true } });
  if (!found?.active) throw new AppError(404, 'ORG_NOT_FOUND', 'Entreprise introuvable.');
  if (admin && found.role !== 'ADMIN') throw new AppError(403, 'ORG_ADMIN_ONLY', 'Réservé à l’administrateur de l’entreprise.');
  return found;
}

organisationsRouter.get('/', asyncHandler(async (request, response) => {
  const rows = await prisma.orgMember.findMany({ where: { userId: userId(request), active: true }, include: { organisation: { include: { _count: { select: { members: { where: { active: true } }, projects: true } } } } }, orderBy: { createdAt: 'asc' } });
  response.json({ data: rows.map(({ organisation, role }) => ({ ...organisation, role })) });
}));

organisationsRouter.post('/', asyncHandler(async (request, response) => {
  const input = z.object({ name: text(2, 120), kind: z.enum(['COMPANY', 'EXPERT_FIRM']).default('COMPANY'), city: optionalText(80) }).parse(request.body);
  const organisation = await prisma.organisation.create({ data: { ...input, members: { create: { userId: userId(request), role: 'ADMIN' } } } });
  response.status(201).json({ data: { ...organisation, role: 'ADMIN' } });
}));

organisationsRouter.get('/:orgId', asyncHandler(async (request, response) => {
  const me = await orgMember(request);
  const seesAll = me.role !== 'MEMBER';
  const [members, projects] = await Promise.all([
    prisma.orgMember.findMany({ where: { organisationId: me.organisationId, active: true }, include: { user: { select: { id: true, name: true, phone: true, email: true, photoUrl: true } } }, orderBy: { createdAt: 'asc' } }),
    prisma.project.findMany({ where: { organisationId: me.organisationId, ...(seesAll ? {} : { memberships: { some: { userId: me.userId, active: true } } }) }, include: { stages: { select: { progress: true } } }, orderBy: { updatedAt: 'desc' } }),
  ]);
  response.json({
    data: {
      ...me.organisation,
      role: me.role,
      members: members.map((m) => ({ ...m.user, role: m.role, joinedAt: m.createdAt })),
      projects: projects.map(({ stages, budget, ...p }) => ({ ...p, budget: me.role === 'ADMIN' || me.role === 'ACCOUNTANT' ? budget : null, progress: progressOf(stages) })),
    },
  });
}));

organisationsRouter.patch('/:orgId', asyncHandler(async (request, response) => {
  const me = await orgMember(request, true);
  const input = z.object({ name: text(2, 120), city: optionalText(80) }).partial().parse(request.body);
  response.json({ data: await prisma.organisation.update({ where: { id: me.organisationId }, data: input }) });
}));

organisationsRouter.patch('/:orgId/members/:userId', asyncHandler(async (request, response) => {
  const me = await orgMember(request, true);
  const input = z.object({ role: orgRole.optional(), active: z.boolean().optional() }).parse(request.body);
  const target = await prisma.orgMember.findUnique({ where: { organisationId_userId: { organisationId: me.organisationId, userId: param(request, 'userId') } } });
  if (!target) throw new AppError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable.');
  const losesAdmin = target.role === 'ADMIN' && (input.active === false || (input.role && input.role !== 'ADMIN'));
  if (losesAdmin && (await prisma.orgMember.count({ where: { organisationId: me.organisationId, role: 'ADMIN', active: true } })) <= 1) {
    throw new AppError(409, 'LAST_ADMIN', 'L’entreprise doit garder au moins un administrateur.');
  }
  response.json({ data: await prisma.orgMember.update({ where: { id: target.id }, data: input }) });
}));

organisationsRouter.get('/:orgId/invitations', asyncHandler(async (request, response) => {
  const me = await orgMember(request, true);
  response.json({ data: await prisma.invitation.findMany({ where: { organisationId: me.organisationId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' } }) });
}));

organisationsRouter.post('/:orgId/invitations', asyncHandler(async (request, response) => {
  const me = await orgMember(request, true);
  const input = z.object({ role: orgRole, phone: phone.optional(), email: email.optional(), note: optionalText(300) }).parse(request.body);
  const invitation = await createInvitation({ kind: 'ORGANISATION', role: input.role, invitedById: me.userId, organisationId: me.organisationId, ...(input.phone ? { phone: input.phone } : {}), ...(input.email ? { email: input.email } : {}), ...(input.note ? { note: input.note } : {}) });
  response.status(201).json({ data: invitation });
}));

organisationsRouter.delete('/:orgId/invitations/:invitationId', asyncHandler(async (request, response) => {
  const me = await orgMember(request, true);
  const { count } = await prisma.invitation.updateMany({ where: { id: param(request, 'invitationId'), organisationId: me.organisationId, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
  if (!count) throw new AppError(404, 'INVITATION_NOT_FOUND', 'Invitation introuvable ou déjà utilisée.');
  response.status(204).end();
}));
