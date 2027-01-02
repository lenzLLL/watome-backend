import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { InvitationKind, OrgRole, Prisma, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { optionalAuth, requireAuth } from '../../common/middleware/auth.js';
import { email, optionalText, param, phone, userId } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { notify } from '../notifications/service.js';
import { MANAGERS, requireRole } from '../projects/access.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const VALID_DAYS = 14;

/** 8 characters without 0/O or 1/I: easy to read out on the phone. */
export function newCode() {
  return Array.from(randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join('');
}

const contact = { phone: phone.optional(), email: email.optional(), note: optionalText(300) };

export async function createInvitation(data: { kind: InvitationKind; role: string; invitedById: string; projectId?: string; organisationId?: string; unitId?: string; phone?: string; email?: string; note?: string }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.invitation.create({ data: { ...data, code: newCode(), expiresAt: new Date(Date.now() + VALID_DAYS * 86_400_000) } });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002' || attempt >= 3) throw error;
    }
  }
}

function state(invitation: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }) {
  if (invitation.acceptedAt) return 'ACCEPTED';
  if (invitation.revokedAt) return 'REVOKED';
  if (invitation.expiresAt < new Date()) return 'EXPIRED';
  return 'PENDING';
}

// Invitations to a site (mounted under /projects/:projectId) ----------------

export const projectInvitationsRouter = Router({ mergeParams: true });

const invitedRoles = ['ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT', 'EXPERT', 'WORKER', 'GUEST'] as const;

projectInvitationsRouter.get('/invitations', asyncHandler(async (request, response) => {
  const m = requireRole(request, MANAGERS);
  const rows = await prisma.invitation.findMany({ where: { projectId: m.projectId }, include: { acceptedBy: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
  response.json({ data: rows.map((i) => ({ ...i, state: state(i) })) });
}));

projectInvitationsRouter.post('/invitations', asyncHandler(async (request, response) => {
  const m = requireRole(request, MANAGERS);
  const input = z.object({ role: z.enum(invitedRoles), ...contact }).parse(request.body);
  if (m.role === 'PROJECT_MANAGER' && input.role === 'ADMIN') throw new AppError(403, 'ROLE_FORBIDDEN', 'Seul le propriétaire invite un administrateur.');
  const invitation = await createInvitation({ kind: 'PROJECT', role: input.role, invitedById: m.userId, projectId: m.projectId, ...(input.phone ? { phone: input.phone } : {}), ...(input.email ? { email: input.email } : {}), ...(input.note ? { note: input.note } : {}) });
  await audit(m.projectId, m.userId, 'INVITATION_SENT', 'Invitation', invitation.id, { role: input.role });
  response.status(201).json({ data: { ...invitation, state: state(invitation) } });
}));

projectInvitationsRouter.delete('/invitations/:invitationId', asyncHandler(async (request, response) => {
  const m = requireRole(request, MANAGERS);
  const { count } = await prisma.invitation.updateMany({ where: { id: param(request, 'invitationId'), projectId: m.projectId, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
  if (!count) throw new AppError(404, 'INVITATION_NOT_FOUND', 'Invitation introuvable ou déjà utilisée.');
  await audit(m.projectId, m.userId, 'INVITATION_REVOKED', 'Invitation', param(request, 'invitationId'));
  response.status(204).end();
}));

// Reading and accepting a code (/invitations) -------------------------------

export const invitationsRouter = Router();

async function byCode(code: string) {
  const invitation = await prisma.invitation.findUnique({
    where: { code: code.trim().toUpperCase() },
    include: {
      project: { select: { id: true, name: true, placeLabel: true, location: true } },
      organisation: { select: { id: true, name: true, kind: true } },
      unit: { select: { id: true, name: true, code: true, property: { select: { id: true, name: true, placeLabel: true } } } },
      invitedBy: { select: { id: true, name: true } },
    },
  });
  if (!invitation) throw new AppError(404, 'INVITATION_NOT_FOUND', 'Ce code d’invitation n’existe pas. Vérifiez-le auprès de la personne qui vous l’a envoyé.');
  return invitation;
}

/** What the code opens, before signing in: the app shows it on the welcome screen. */
invitationsRouter.get('/:code', optionalAuth, asyncHandler(async (request, response) => {
  const i = await byCode(param(request, 'code'));
  response.json({ data: { code: i.code, kind: i.kind, role: i.role, state: state(i), expiresAt: i.expiresAt, invitedBy: i.invitedBy, project: i.project, organisation: i.organisation, unit: i.unit } });
}));

invitationsRouter.post('/:code/accept', requireAuth, asyncHandler(async (request, response) => {
  const me = userId(request);
  const i = await byCode(param(request, 'code'));
  const current = state(i);
  if (current !== 'PENDING') {
    const messages = { ACCEPTED: 'Cette invitation a déjà été utilisée.', REVOKED: 'Cette invitation a été annulée.', EXPIRED: 'Cette invitation a expiré : demandez-en une nouvelle.' } as const;
    throw new AppError(410, `INVITATION_${current}`, messages[current]);
  }
  const opened = await prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<{ kind: InvitationKind; id: string }> => {
    const taken = await tx.invitation.updateMany({ where: { id: i.id, acceptedAt: null, revokedAt: null }, data: { acceptedAt: new Date(), acceptedById: me } });
    if (!taken.count) throw new AppError(410, 'INVITATION_ACCEPTED', 'Cette invitation a déjà été utilisée.');
    if (i.kind === 'PROJECT' && i.projectId) {
      const existing = await tx.membership.findUnique({ where: { projectId_userId: { projectId: i.projectId, userId: me } } });
      if (existing?.role === 'OWNER') throw new AppError(409, 'ALREADY_OWNER', 'Vous êtes déjà le propriétaire de ce chantier.');
      await tx.membership.upsert({ where: { projectId_userId: { projectId: i.projectId, userId: me } }, create: { projectId: i.projectId, userId: me, role: i.role as Role }, update: { role: i.role as Role, active: true } });
      return { kind: 'PROJECT', id: i.projectId };
    }
    if (i.kind === 'ORGANISATION' && i.organisationId) {
      await tx.orgMember.upsert({ where: { organisationId_userId: { organisationId: i.organisationId, userId: me } }, create: { organisationId: i.organisationId, userId: me, role: i.role as OrgRole }, update: { role: i.role as OrgRole, active: true } });
      return { kind: 'ORGANISATION', id: i.organisationId };
    }
    if (i.kind === 'TENANCY' && i.unitId) {
      const lease = await tx.lease.findFirst({ where: { unitId: i.unitId, active: true }, orderBy: { startsAt: 'desc' } });
      if (!lease) throw new AppError(409, 'NO_ACTIVE_LEASE', 'Ce logement n’a pas de bail en cours : demandez au propriétaire de le créer.');
      if (lease.tenantUserId && lease.tenantUserId !== me) throw new AppError(409, 'LEASE_TAKEN', 'Ce bail est déjà relié à un autre compte.');
      await tx.lease.update({ where: { id: lease.id }, data: { tenantUserId: me } });
      return { kind: 'TENANCY', id: lease.id };
    }
    throw new AppError(410, 'INVITATION_REVOKED', 'Cette invitation n’est plus valable.');
  });
  if (i.projectId) await audit(i.projectId, me, 'INVITATION_ACCEPTED', 'Invitation', i.id, { role: i.role });
  const place = i.project?.name ?? i.organisation?.name ?? (i.unit ? `${i.unit.property.name}, ${i.unit.name}` : '');
  const newcomer = await prisma.user.findUniqueOrThrow({ where: { id: me }, select: { name: true } });
  await notify([i.invitedById], { kind: 'INVITATION_ACCEPTED', title: 'Invitation acceptée', body: `${newcomer.name} a rejoint ${place}.`, ...(i.projectId ? { projectId: i.projectId } : {}) }, me);
  response.json({ data: { kind: i.kind, role: i.role, opened } });
}));
