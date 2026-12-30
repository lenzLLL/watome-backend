import { Router, type Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';
import type { Role } from '@prisma/client';

export const projectsRouter = Router();
projectsRouter.use(requireAuth);

const roleValues = ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT', 'EXPERT', 'WORKER', 'TENANT'] as const;
const projectInput = z.object({ name: z.string().trim().min(2).max(120), location: z.string().trim().max(180).optional(), budget: z.number().int().nonnegative().default(0) });

async function access(request: Request, roles?: Role[]) {
  const projectId = String(request.params.projectId ?? '');
  const member = await prisma.membership.findUnique({ where: { projectId_userId: { projectId, userId: request.userId! } }, include: { project: true } });
  if (!member?.active) throw new AppError(404, 'PROJECT_NOT_FOUND', 'Chantier introuvable.');
  if (roles && !roles.includes(member.role)) throw new AppError(403, 'ROLE_FORBIDDEN', 'Votre rÃ´le ne permet pas cette action.');
  return member;
}

function mediaReference(projectId: string) {
  return z.string().trim().min(1).max(2048).refine(
    (value) => z.url().safeParse(value).success || value.startsWith(`watome/projects/${projectId}/`),
    'Le fichier doit être une URL ou un objet S3 de ce chantier.',
  );
}
async function audit(projectId: string, actorId: string, action: string, entity: string, entityId: string, metadata?: unknown) {
  await prisma.auditEvent.create({ data: { projectId, actorId, action, entity, entityId, ...(metadata ? { metadata: metadata as object } : {}) } });
}

projectsRouter.get('/', asyncHandler(async (request, response) => {
  const memberships = await prisma.membership.findMany({ where: { userId: request.userId, active: true }, include: { project: true }, orderBy: { project: { updatedAt: 'desc' } } });
  response.json({ data: memberships.map(({ role, project }) => ({ ...project, role })) });
}));

projectsRouter.post('/', asyncHandler(async (request, response) => {
  const input = projectInput.parse(request.body);
  const project = await prisma.project.create({ data: {
    ...input,
    memberships: { create: { userId: request.userId!, role: 'OWNER' } },
    stages: { create: [
      { name: 'Fondations', position: 1, status: 'IN_PROGRESS', progress: 60 },
      { name: 'Gros Å“uvre', position: 2 },
      { name: 'Second Å“uvre', position: 3 },
      { name: 'Finitions', position: 4 },
    ] },
  } });
  response.status(201).json({ data: { ...project, role: 'OWNER' } });
}));

projectsRouter.get('/:projectId', asyncHandler(async (request, response) => {
  const member = await access(request);
  response.json({ data: { ...member.project, role: member.role } });
}));

projectsRouter.patch('/:projectId', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER']);
  const input = projectInput.partial().parse(request.body);
  const project = await prisma.project.update({ where: { id: member.projectId }, data: input });
  response.json({ data: project });
}));

projectsRouter.get('/:projectId/dashboard', asyncHandler(async (request, response) => {
  const member = await access(request);
  const projectId = member.projectId;
  const [tasks, pendingExpenses, spent, transfers, orders, stages, lowStock, latestReports] = await Promise.all([
    prisma.task.groupBy({ by: ['status'], where: { projectId }, _count: true }),
    prisma.expense.aggregate({ where: { projectId, status: 'PENDING' }, _sum: { amount: true }, _count: true }),
    prisma.expense.aggregate({ where: { projectId, status: 'APPROVED' }, _sum: { amount: true } }),
    prisma.fundTransfer.findMany({ where: { projectId, status: { in: ['SENT', 'DISPUTED'] } }, orderBy: { createdAt: 'desc' }, take: 5, include: { sender: { select: { id: true, name: true } }, receiver: { select: { id: true, name: true } } } }),
    prisma.materialOrder.findMany({ where: { projectId, status: { in: ['ORDERED', 'CONFIRMED', 'DELIVERED', 'DISCREPANCY'] } }, orderBy: { expectedAt: 'asc' }, take: 5 }),
    prisma.projectStage.findMany({ where: { projectId }, orderBy: { position: 'asc' } }),
    prisma.stockItem.findMany({ where: { projectId }, orderBy: { quantity: 'asc' } }),
    prisma.dailyReport.findMany({ where: { projectId }, take: 3, orderBy: { createdAt: 'desc' }, include: { author: { select: { id: true, name: true } } } }),
  ]);
  response.json({ data: { role: member.role, project: member.project, tasks, expenses: { pendingAmount: pendingExpenses._sum.amount ?? 0, pendingCount: pendingExpenses._count, approvedAmount: spent._sum.amount ?? 0 }, transfers, orders, stages, lowStock: lowStock.filter((item) => item.quantity <= item.minStock), latestReports } });
}));

projectsRouter.get('/:projectId/members', asyncHandler(async (request, response) => {
  const member = await access(request);
  const memberships = await prisma.membership.findMany({ where: { projectId: member.projectId, active: true }, include: { user: { select: { id: true, name: true, email: true } } }, orderBy: { createdAt: 'asc' } });
  response.json({ data: memberships.map(({ user, role, createdAt }) => ({ ...user, role, joinedAt: createdAt })) });
}));

projectsRouter.post('/:projectId/members', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN']);
  const input = z.object({ email: z.email().transform((value) => value.toLowerCase()), role: z.enum(roleValues).refine((value) => value !== 'OWNER') }).parse(request.body);
  const user = await prisma.user.findUnique({ where: { email: input.email }, select: { id: true, name: true, email: true } });
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'CrÃ©ez dâ€™abord le compte Watome de cette personne.');
  const membership = await prisma.membership.upsert({ where: { projectId_userId: { projectId: member.projectId, userId: user.id } }, create: { projectId: member.projectId, userId: user.id, role: input.role }, update: { role: input.role, active: true } });
  await audit(member.projectId, request.userId!, 'MEMBER_ADDED', 'Membership', membership.id, { role: input.role });
  response.status(201).json({ data: { ...user, role: membership.role } });
}));

projectsRouter.get('/:projectId/tasks', asyncHandler(async (request, response) => {
  const member = await access(request);
  const tasks = await prisma.task.findMany({ where: { projectId: member.projectId }, include: { assignee: { select: { id: true, name: true } } }, orderBy: [{ status: 'asc' }, { dueAt: 'asc' }] });
  response.json({ data: tasks });
}));

projectsRouter.post('/:projectId/tasks', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER']);
  const input = z.object({ title: z.string().trim().min(2).max(180), description: z.string().max(2000).optional(), dueAt: z.coerce.date().optional(), blockedBy: z.string().max(300).optional(), assigneeId: z.string().optional() }).parse(request.body);
  if (input.assigneeId) await assertProjectMember(member.projectId, input.assigneeId);
  const task = await prisma.task.create({ data: { projectId: member.projectId, ...input } });
  await audit(member.projectId, request.userId!, 'TASK_CREATED', 'Task', task.id);
  response.status(201).json({ data: task });
}));

projectsRouter.patch('/:projectId/tasks/:taskId', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'EXPERT', 'WORKER']);
  const input = z.object({ title: z.string().trim().min(2).max(180).optional(), description: z.string().max(2000).nullable().optional(), status: z.enum(['TODO', 'IN_PROGRESS', 'BLOCKED', 'DONE']).optional(), dueAt: z.coerce.date().nullable().optional(), blockedBy: z.string().max(300).nullable().optional(), assigneeId: z.string().nullable().optional() }).parse(request.body);
  if (input.assigneeId) await assertProjectMember(member.projectId, input.assigneeId);
  const result = await prisma.task.updateMany({ where: { id: String(request.params.taskId), projectId: member.projectId }, data: input });
  if (!result.count) throw new AppError(404, 'TASK_NOT_FOUND', 'TÃ¢che introuvable.');
  const task = await prisma.task.findUnique({ where: { id: String(request.params.taskId) } });
  await audit(member.projectId, request.userId!, 'TASK_UPDATED', 'Task', task!.id, { status: task!.status });
  response.json({ data: task });
}));

projectsRouter.get('/:projectId/expenses', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT', 'EXPERT']);
  const expenses = await prisma.expense.findMany({ where: { projectId: member.projectId }, include: { creator: { select: { id: true, name: true } }, reviewer: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' } });
  response.json({ data: expenses });
}));

projectsRouter.post('/:projectId/expenses', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'WORKER']);
  const input = z.object({ title: z.string().trim().min(2).max(180), amount: z.number().int().positive().max(2_000_000_000), supplier: z.string().trim().max(180).optional(), receiptUrl: mediaReference(member.projectId).optional() }).parse(request.body);
  const expense = await prisma.expense.create({ data: { projectId: member.projectId, creatorId: request.userId!, ...input } });
  await audit(member.projectId, request.userId!, 'EXPENSE_SUBMITTED', 'Expense', expense.id, { amount: expense.amount });
  response.status(201).json({ data: expense });
}));

projectsRouter.patch('/:projectId/expenses/:expenseId/review', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'ACCOUNTANT']);
  const input = z.object({ decision: z.enum(['APPROVE', 'NEEDS_INFO', 'REJECT']), note: z.string().trim().max(1200).optional() }).parse(request.body);
  if (input.decision !== 'APPROVE' && !input.note) throw new AppError(400, 'NOTE_REQUIRED', 'Ajoutez une explication pour cette dÃ©cision.');
  const expense = await prisma.expense.findFirst({ where: { id: String(request.params.expenseId), projectId: member.projectId } });
  if (!expense) throw new AppError(404, 'EXPENSE_NOT_FOUND', 'DÃ©pense introuvable.');
  if (!['PENDING', 'NEEDS_INFO'].includes(expense.status)) throw new AppError(409, 'EXPENSE_ALREADY_CLOSED', 'Cette dÃ©pense a dÃ©jÃ  Ã©tÃ© traitÃ©e.');
  const updated = await prisma.expense.update({ where: { id: expense.id }, data: { status: input.decision === 'APPROVE' ? 'APPROVED' : input.decision === 'NEEDS_INFO' ? 'NEEDS_INFO' : 'REJECTED', reviewerId: request.userId!, reviewNote: input.note ?? null, reviewedAt: new Date() } });
  await audit(member.projectId, request.userId!, `EXPENSE_${input.decision}`, 'Expense', expense.id, { note: input.note });
  response.json({ data: updated });
}));

projectsRouter.patch('/:projectId/expenses/:expenseId/respond', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'WORKER']);
  const input = z.object({ note: z.string().trim().min(3).max(1200), receiptUrl: mediaReference(member.projectId).optional() }).parse(request.body);
  const expense = await prisma.expense.findFirst({ where: { id: String(request.params.expenseId), projectId: member.projectId, status: 'NEEDS_INFO' } });
  if (!expense) throw new AppError(404, 'EXPENSE_NOT_FOUND', 'Demande de prÃ©cision introuvable.');
  if (expense.creatorId !== request.userId && !['OWNER', 'ADMIN', 'PROJECT_MANAGER'].includes(member.role)) throw new AppError(403, 'NOT_EXPENSE_CREATOR', 'Seule la personne Ã  lâ€™origine de la dÃ©pense peut rÃ©pondre.');
  const updated = await prisma.expense.update({ where: { id: expense.id }, data: { status: 'PENDING', reviewNote: `RÃ©ponse du chantier : ${input.note}`, ...(input.receiptUrl ? { receiptUrl: input.receiptUrl } : {}) } });
  await audit(member.projectId, request.userId!, 'EXPENSE_RESPONSE', 'Expense', expense.id);
  response.json({ data: updated });
}));

projectsRouter.get('/:projectId/transfers', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT']);
  const transfers = await prisma.fundTransfer.findMany({ where: { projectId: member.projectId }, include: { sender: { select: { id: true, name: true } }, receiver: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' } });
  response.json({ data: transfers });
}));

projectsRouter.post('/:projectId/transfers', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'ACCOUNTANT']);
  const input = z.object({ receiverId: z.string().min(1), amount: z.number().int().positive().max(2_000_000_000), channel: z.string().trim().min(2).max(80), reference: z.string().trim().max(120).optional(), note: z.string().trim().max(500).optional() }).parse(request.body);
  await assertProjectMember(member.projectId, input.receiverId);
  const transfer = await prisma.fundTransfer.create({ data: { projectId: member.projectId, senderId: request.userId!, ...input } });
  await audit(member.projectId, request.userId!, 'FUNDS_SENT', 'FundTransfer', transfer.id, { amount: transfer.amount });
  response.status(201).json({ data: transfer });
}));

projectsRouter.patch('/:projectId/transfers/:transferId/receipt', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER']);
  const input = z.object({ received: z.boolean(), note: z.string().trim().max(1000).optional() }).parse(request.body);
  const transfer = await prisma.fundTransfer.findFirst({ where: { id: String(request.params.transferId), projectId: member.projectId } });
  if (!transfer) throw new AppError(404, 'TRANSFER_NOT_FOUND', 'Envoi de fonds introuvable.');
  if (member.role === 'SITE_MANAGER' && transfer.receiverId && transfer.receiverId !== request.userId) throw new AppError(403, 'NOT_TRANSFER_RECEIVER', 'Cet envoi ne vous est pas destinÃ©.');
  if (!['SENT', 'DISPUTED'].includes(transfer.status)) throw new AppError(409, 'TRANSFER_ALREADY_CLOSED', 'Cet envoi a dÃ©jÃ  Ã©tÃ© confirmÃ©.');
  const updated = await prisma.fundTransfer.update({ where: { id: transfer.id }, data: { status: input.received ? 'RECEIVED' : 'DISPUTED', receiverId: request.userId!, note: input.note ?? transfer.note, confirmedAt: input.received ? new Date() : null } });
  await audit(member.projectId, request.userId!, input.received ? 'FUNDS_RECEIVED' : 'FUNDS_DISPUTED', 'FundTransfer', transfer.id, { note: input.note });
  response.json({ data: updated });
}));

projectsRouter.get('/:projectId/orders', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT', 'EXPERT']);
  response.json({ data: await prisma.materialOrder.findMany({ where: { projectId: member.projectId }, orderBy: { createdAt: 'desc' } }) });
}));

projectsRouter.post('/:projectId/orders', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT']);
  const input = z.object({ title: z.string().trim().min(2).max(180), supplier: z.string().trim().min(2).max(180), amount: z.number().int().nonnegative().max(2_000_000_000), quantity: z.number().int().positive().optional(), expectedAt: z.coerce.date().optional() }).parse(request.body);
  const order = await prisma.materialOrder.create({ data: { projectId: member.projectId, ...input } });
  await audit(member.projectId, request.userId!, 'ORDER_CREATED', 'MaterialOrder', order.id);
  response.status(201).json({ data: order });
}));

projectsRouter.patch('/:projectId/orders/:orderId', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT']);
  const input = z.object({ status: z.enum(['CONFIRMED', 'DELIVERED', 'RECEIVED', 'DISCREPANCY']), discrepancy: z.string().trim().max(1000).optional() }).parse(request.body);
  if (input.status === 'DISCREPANCY' && !input.discrepancy) throw new AppError(400, 'DISCREPANCY_NOTE_REQUIRED', 'DÃ©crivez lâ€™Ã©cart constatÃ© Ã  la rÃ©ception.');
  const order = await prisma.materialOrder.findFirst({ where: { id: String(request.params.orderId), projectId: member.projectId } });
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Commande introuvable.');
  const allowed: Record<string, string[]> = { ORDERED: ['CONFIRMED'], CONFIRMED: ['DELIVERED'], DELIVERED: ['RECEIVED', 'DISCREPANCY'], DISCREPANCY: ['RECEIVED'] };
  if (!allowed[order.status]?.includes(input.status)) throw new AppError(409, 'INVALID_ORDER_TRANSITION', 'Cette Ã©tape de commande ne peut pas Ãªtre appliquÃ©e.');
  const updated = await prisma.materialOrder.update({ where: { id: order.id }, data: { status: input.status, discrepancy: input.discrepancy ?? order.discrepancy, ...(input.status === 'RECEIVED' ? { receivedAt: new Date() } : {}) } });
  await audit(member.projectId, request.userId!, `ORDER_${input.status}`, 'MaterialOrder', order.id, { discrepancy: input.discrepancy });
  response.json({ data: updated });
}));

projectsRouter.get('/:projectId/stages', asyncHandler(async (request, response) => {
  const member = await access(request);
  response.json({ data: await prisma.projectStage.findMany({ where: { projectId: member.projectId }, orderBy: { position: 'asc' } }) });
}));

projectsRouter.patch('/:projectId/stages/:stageId/plan', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'EXPERT']);
  const input = z.object({ decision: z.enum(['APPROVED', 'CHANGES_REQUESTED']), note: z.string().trim().max(1200).optional() }).parse(request.body);
  if (input.decision === 'CHANGES_REQUESTED' && !input.note) throw new AppError(400, 'NOTE_REQUIRED', 'Expliquez les modifications attendues.');
  const stage = await prisma.projectStage.findFirst({ where: { id: String(request.params.stageId), projectId: member.projectId } });
  if (!stage) throw new AppError(404, 'STAGE_NOT_FOUND', 'Ã‰tape introuvable.');
  const updated = await prisma.projectStage.update({ where: { id: stage.id }, data: { planStatus: input.decision, planNote: input.decision === 'APPROVED' ? null : input.note } });
  await audit(member.projectId, request.userId!, `PLAN_${input.decision}`, 'ProjectStage', stage.id, { note: input.note });
  response.json({ data: updated });
}));

projectsRouter.patch('/:projectId/stages/:stageId/progress', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER']);
  const input = z.object({ progress: z.number().int().min(0).max(100) }).parse(request.body);
  const stage = await prisma.projectStage.findFirst({ where: { id: String(request.params.stageId), projectId: member.projectId } });
  if (!stage) throw new AppError(404, 'STAGE_NOT_FOUND', 'Ã‰tape introuvable.');
  if (stage.planStatus !== 'APPROVED' && input.progress > stage.progress) throw new AppError(409, 'PLAN_NOT_APPROVED', 'Le plan doit Ãªtre approuvÃ© avant de faire progresser cette Ã©tape.');
  const updated = await prisma.projectStage.update({ where: { id: stage.id }, data: { progress: input.progress, status: input.progress === 100 ? 'DONE' : input.progress ? 'IN_PROGRESS' : 'UPCOMING' } });
  await audit(member.projectId, request.userId!, 'STAGE_PROGRESS_UPDATED', 'ProjectStage', stage.id, { progress: input.progress });
  response.json({ data: updated });
}));

projectsRouter.get('/:projectId/reports', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'EXPERT', 'ACCOUNTANT']);
  response.json({ data: await prisma.dailyReport.findMany({ where: { projectId: member.projectId }, include: { author: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' }, take: 100 }) });
}));

projectsRouter.post('/:projectId/reports', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER']);
  const input = z.object({ summary: z.string().trim().min(5).max(5000), blockers: z.array(z.string().trim().min(2).max(300)).max(30).default([]), photos: z.array(mediaReference(member.projectId)).max(30).default([]), workforce: z.number().int().min(0).max(1000).default(0) }).parse(request.body);
  const report = await prisma.dailyReport.create({ data: { projectId: member.projectId, authorId: request.userId!, ...input } });
  await audit(member.projectId, request.userId!, 'DAILY_REPORT_CREATED', 'DailyReport', report.id, { blockers: input.blockers.length });
  response.status(201).json({ data: report });
}));

projectsRouter.get('/:projectId/stock', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER', 'ACCOUNTANT', 'EXPERT']);
  response.json({ data: await prisma.stockItem.findMany({ where: { projectId: member.projectId }, orderBy: { name: 'asc' } }) });
}));

projectsRouter.put('/:projectId/stock/:stockId', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER']);
  const input = z.object({ quantity: z.number().int().min(0), minStock: z.number().int().min(0).optional() }).parse(request.body);
  const stock = await prisma.stockItem.findFirst({ where: { id: String(request.params.stockId), projectId: member.projectId } });
  if (!stock) throw new AppError(404, 'STOCK_ITEM_NOT_FOUND', 'Article introuvable.');
  const updated = await prisma.stockItem.update({ where: { id: stock.id }, data: input });
  await audit(member.projectId, request.userId!, 'STOCK_UPDATED', 'StockItem', stock.id, input);
  response.json({ data: updated });
}));

projectsRouter.post('/:projectId/stock', asyncHandler(async (request, response) => {
  const member = await access(request, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'SITE_MANAGER']);
  const input = z.object({ name: z.string().trim().min(2).max(120), quantity: z.number().int().min(0), unit: z.string().trim().min(1).max(30), minStock: z.number().int().min(0).default(0) }).parse(request.body);
  const item = await prisma.stockItem.create({ data: { projectId: member.projectId, ...input } });
  await audit(member.projectId, request.userId!, 'STOCK_ITEM_CREATED', 'StockItem', item.id);
  response.status(201).json({ data: item });
}));

projectsRouter.get('/:projectId/activity', asyncHandler(async (request, response) => {
  const member = await access(request);
  const events = await prisma.auditEvent.findMany({ where: { projectId: member.projectId }, include: { actor: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
  response.json({ data: events });
}));

async function assertProjectMember(projectId: string, userId: string) {
  const membership = await prisma.membership.findUnique({ where: { projectId_userId: { projectId, userId } }, select: { active: true } });
  if (!membership?.active) throw new AppError(400, 'INVALID_ASSIGNEE', 'Cette personne ne fait pas partie du chantier.');
}

