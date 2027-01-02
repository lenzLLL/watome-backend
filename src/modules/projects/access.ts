import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Membership, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../common/errors.js';

/** Who runs the site. */
export const MANAGERS: Role[] = ['OWNER', 'ADMIN', 'PROJECT_MANAGER'];
/** Who works on the site every day. */
export const SITE_ROLES: Role[] = ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER'];
/** Who sees the site's money. */
export const MONEY_ROLES: Role[] = ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'ACCOUNTANT', 'SITE_MANAGER'];
/** Who decides on the money. */
export const FINANCE_DECIDERS: Role[] = ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'ACCOUNTANT'];
/** Everyone who follows the work (not a tenant). */
export const FOLLOWERS: Role[] = ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT', 'EXPERT', 'WORKER', 'GUEST'];

export function canSeeMoney(member: Pick<Membership, 'role' | 'financeAccess'>) {
  return MONEY_ROLES.includes(member.role) || (member.role === 'GUEST' && member.financeAccess);
}

/** Loads the signed-in person's membership of the project in the URL; a stranger gets a 404. */
export const loadMember: RequestHandler = async (request: Request, _response: Response, next: NextFunction) => {
  try {
    const projectId = String(request.params.projectId ?? '');
    const member = await prisma.membership.findUnique({ where: { projectId_userId: { projectId, userId: request.userId! } }, include: { project: true } });
    if (!member?.active) throw new AppError(404, 'PROJECT_NOT_FOUND', 'Chantier introuvable.');
    request.member = member;
    next();
  } catch (error) {
    next(error);
  }
};

export function member(request: Request) {
  if (!request.member) throw new AppError(404, 'PROJECT_NOT_FOUND', 'Chantier introuvable.');
  return request.member;
}

/** The membership, when its role is one of these. */
export function requireRole(request: Request, roles: Role[]) {
  const m = member(request);
  if (!roles.includes(m.role)) throw new AppError(403, 'ROLE_FORBIDDEN', 'Votre rôle ne permet pas cette action.');
  return m;
}

/** The membership, when it may see the money. */
export function requireMoney(request: Request) {
  const m = member(request);
  if (!canSeeMoney(m)) throw new AppError(403, 'MONEY_FORBIDDEN', 'Les montants de ce chantier sont réservés au propriétaire et à l’équipe de gestion.');
  return m;
}

/** Site roles plus the expert: who records what is seen on site. */
export const FIELD_ROLES: Role[] = ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'EXPERT'];

/** A person who takes part in the project (to assign a task, to receive money). */
export async function activeMember(projectId: string, userId: string, roles?: Role[]) {
  const found = await prisma.membership.findUnique({ where: { projectId_userId: { projectId, userId } }, select: { active: true, role: true } });
  if (!found?.active || (roles && !roles.includes(found.role))) throw new AppError(400, 'NOT_A_MEMBER', 'Cette personne ne fait pas partie de l’équipe du chantier.');
  return found;
}

export async function hasExpert(projectId: string) {
  return (await prisma.membership.count({ where: { projectId, role: 'EXPERT', active: true } })) > 0;
}

/** Plans and finished stages are validated by the expert when the site has one, else by its managers. */
export async function requireReviewer(request: Request) {
  const m = member(request);
  const expert = await hasExpert(m.projectId);
  if (expert ? m.role !== 'EXPERT' : !MANAGERS.includes(m.role)) {
    throw new AppError(403, 'REVIEW_FORBIDDEN', expert ? 'La validation revient à l’expert du chantier.' : 'Votre rôle ne permet pas cette validation.');
  }
  return m;
}
