import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { PropertyRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../common/errors.js';

export type PropertyPlace = PropertyRole | 'TENANT';

/** Who manages the property day to day. */
export const KEEPERS: PropertyPlace[] = ['OWNER', 'CO_OWNER', 'MANAGER'];
/** Who owns a share and votes. */
export const OWNERS: PropertyPlace[] = ['OWNER', 'CO_OWNER'];

/** Owners, co-owners and managers by their role; a tenant through an active lease; others get a 404. */
export const loadProperty: RequestHandler = async (request: Request, _response: Response, next: NextFunction) => {
  try {
    const propertyId = String(request.params.propertyId ?? '');
    const me = request.userId!;
    const property = await prisma.property.findUnique({ where: { id: propertyId } });
    if (!property) throw new AppError(404, 'PROPERTY_NOT_FOUND', 'Bien introuvable.');
    const role = await prisma.propertyMember.findUnique({ where: { propertyId_userId: { propertyId, userId: me } } });
    if (role) {
      request.propertyAccess = { property, userId: me, role: role.role, unitIds: [], leaseIds: [] };
      return next();
    }
    const leases = await prisma.lease.findMany({ where: { tenantUserId: me, active: true, unit: { propertyId } }, select: { id: true, unitId: true } });
    if (!leases.length) throw new AppError(404, 'PROPERTY_NOT_FOUND', 'Bien introuvable.');
    request.propertyAccess = { property, userId: me, role: 'TENANT', unitIds: leases.map((l) => l.unitId), leaseIds: leases.map((l) => l.id) };
    next();
  } catch (error) {
    next(error);
  }
};

export function place(request: Request) {
  if (!request.propertyAccess) throw new AppError(404, 'PROPERTY_NOT_FOUND', 'Bien introuvable.');
  return request.propertyAccess;
}

export function requirePlace(request: Request, roles: PropertyPlace[]) {
  const p = place(request);
  if (!roles.includes(p.role)) throw new AppError(403, 'ROLE_FORBIDDEN', 'Votre rôle ne permet pas cette action.');
  return p;
}

/** A unit of this property; a tenant reaches only their own. */
export async function unitOf(request: Request, unitId: string) {
  const p = place(request);
  if (p.role === 'TENANT' && !p.unitIds.includes(unitId)) throw new AppError(404, 'UNIT_NOT_FOUND', 'Logement introuvable.');
  const unit = await prisma.unit.findFirst({ where: { id: unitId, propertyId: p.property.id } });
  if (!unit) throw new AppError(404, 'UNIT_NOT_FOUND', 'Logement introuvable.');
  return unit;
}

/** The people to tell about the property: its owners and managers. */
export async function keeperIds(propertyId: string) {
  const rows = await prisma.propertyMember.findMany({ where: { propertyId }, select: { userId: true } });
  return rows.map((r) => r.userId);
}
