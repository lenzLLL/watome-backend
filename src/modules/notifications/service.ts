import type { Role } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

export type NotificationInput = {
  kind: string;
  title: string;
  body: string;
  projectId?: string;
  entity?: string;
  entityId?: string;
};

/** Tells these people something; a person is never told about their own action. */
export async function notify(userIds: (string | null | undefined)[], input: NotificationInput, exceptUserId?: string) {
  const ids = [...new Set(userIds.filter((id): id is string => Boolean(id) && id !== exceptUserId))];
  if (ids.length === 0) return;
  await prisma.notification.createMany({ data: ids.map((userId) => ({ userId, ...input })) });
}

/** Tells the project's members who hold one of these roles. */
export async function notifyRoles(projectId: string, roles: Role[], input: NotificationInput, exceptUserId?: string) {
  const members = await prisma.membership.findMany({ where: { projectId, active: true, role: { in: roles } }, select: { userId: true } });
  await notify(members.map((m) => m.userId), { ...input, projectId }, exceptUserId);
}

/** 2 800 000 FCFA */
export function fcfa(value: number) {
  return `${new Intl.NumberFormat('fr-FR').format(value).replace(/\u202f|\u00a0/g, ' ')} FCFA`;
}
