import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

/** One line of the project's activity log. */
export async function audit(projectId: string, actorId: string, action: string, entity: string, entityId: string, metadata?: Prisma.InputJsonValue) {
  await prisma.auditEvent.create({ data: { projectId, actorId, action, entity, entityId, ...(metadata !== undefined ? { metadata } : {}) } });
}
