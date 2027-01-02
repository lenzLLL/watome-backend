import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { amount, date, keyIn, latitude, longitude, nextCursor, optionalText, page, param, projectPrefix, text } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { mediaUrl, mediaUrls } from '../../lib/storage.js';
import { fcfa, notify, notifyRoles } from '../notifications/service.js';
import { activeMember, FIELD_ROLES, FOLLOWERS, MANAGERS, member, MONEY_ROLES, requireMoney, requireRole, SITE_ROLES } from './access.js';

/** Tasks, daily reports, the photo journal, the stock and the material orders of a site. */
export const workRouter = Router({ mergeParams: true });

const person = { select: { id: true, name: true, photoUrl: true } } as const;
const taskStatus = z.enum(['TODO', 'IN_PROGRESS', 'BLOCKED', 'DONE']);

// Tasks --------------------------------------------------------------------

workRouter.get('/tasks', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const status = taskStatus.optional().parse(request.query.status || undefined);
  const mine = request.query.mine === '1';
  const tasks = await prisma.task.findMany({
    where: { projectId: m.projectId, ...(status ? { status } : {}), ...(mine ? { assigneeId: m.userId } : {}) },
    include: { assignee: person },
    orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }],
    take: 300,
  });
  const now = new Date();
  response.json({ data: tasks.map((t) => ({ ...t, late: t.status !== 'DONE' && !!t.dueAt && t.dueAt < now })) });
}));

workRouter.post('/tasks', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object({ title: text(2, 160), description: optionalText(2000), dueAt: date.optional(), assigneeId: z.string().min(1).optional() }).parse(request.body);
  if (input.assigneeId) await activeMember(m.projectId, input.assigneeId);
  const task = await prisma.task.create({ data: { projectId: m.projectId, ...input }, include: { assignee: person } });
  await audit(m.projectId, m.userId, 'TASK_CREATED', 'Task', task.id, { title: task.title });
  await notify([task.assigneeId], { kind: 'TASK_ASSIGNED', title: 'Nouvelle tâche', body: task.title, projectId: m.projectId, entity: 'Task', entityId: task.id }, m.userId);
  response.status(201).json({ data: task });
}));

workRouter.patch('/tasks/:taskId', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const task = await prisma.task.findFirst({ where: { id: param(request, 'taskId'), projectId: m.projectId } });
  if (!task) throw new AppError(404, 'TASK_NOT_FOUND', 'Tâche introuvable.');
  const input = z.object({
    title: text(2, 160).optional(),
    description: optionalText(2000),
    dueAt: date.nullable().optional(),
    assigneeId: z.string().min(1).nullable().optional(),
    status: taskStatus.optional(),
    blockedBy: optionalText(300),
  }).parse(request.body);
  const runsSite = SITE_ROLES.includes(m.role);
  // The person doing the task moves it forward; the rest is for those who run the site.
  const onlyStatus = Object.keys(input).every((k) => k === 'status' || k === 'blockedBy');
  if (!runsSite && !(task.assigneeId === m.userId && onlyStatus)) throw new AppError(403, 'ROLE_FORBIDDEN', 'Votre rôle ne permet pas cette action.');
  if (input.status === 'BLOCKED' && !input.blockedBy) throw new AppError(400, 'REASON_REQUIRED', 'Dites ce qui bloque la tâche.');
  if (input.assigneeId) await activeMember(m.projectId, input.assigneeId);
  const updated = await prisma.task.update({
    where: { id: task.id },
    data: { ...input, ...(input.status && input.status !== 'BLOCKED' ? { blockedBy: null } : {}) },
    include: { assignee: person },
  });
  await audit(m.projectId, m.userId, input.status ? `TASK_${input.status}` : 'TASK_UPDATED', 'Task', task.id);
  if (input.status === 'BLOCKED') await notifyRoles(m.projectId, SITE_ROLES, { kind: 'TASK_BLOCKED', title: 'Tâche bloquée', body: `${task.title} : ${input.blockedBy}`, entity: 'Task', entityId: task.id }, m.userId);
  if (input.assigneeId && input.assigneeId !== task.assigneeId) await notify([input.assigneeId], { kind: 'TASK_ASSIGNED', title: 'Nouvelle tâche', body: updated.title, projectId: m.projectId, entity: 'Task', entityId: task.id }, m.userId);
  response.json({ data: updated });
}));

workRouter.delete('/tasks/:taskId', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const { count } = await prisma.task.deleteMany({ where: { id: param(request, 'taskId'), projectId: m.projectId } });
  if (!count) throw new AppError(404, 'TASK_NOT_FOUND', 'Tâche introuvable.');
  await audit(m.projectId, m.userId, 'TASK_DELETED', 'Task', param(request, 'taskId'));
  response.status(204).end();
}));

// Daily reports ------------------------------------------------------------

workRouter.get('/reports', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const paging = page(request, 20);
  const reports = await prisma.dailyReport.findMany({ where: { projectId: m.projectId }, include: { author: person }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...paging });
  const data = await Promise.all(reports.map(async (r) => ({ ...r, photoUrls: await mediaUrls(r.photos) })));
  response.json({ data, nextCursor: nextCursor(reports, paging.take) });
}));

workRouter.post('/reports', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object({
    summary: text(3, 3000),
    blockers: z.array(text(2, 300)).max(20).default([]),
    photoKeys: z.array(keyIn(projectPrefix(m.projectId))).max(20).default([]),
    workforce: z.number().int().min(0).max(2000).default(0),
  }).parse(request.body);
  const report = await prisma.dailyReport.create({ data: { projectId: m.projectId, authorId: m.userId, summary: input.summary, blockers: input.blockers, photos: input.photoKeys, workforce: input.workforce }, include: { author: person } });
  await audit(m.projectId, m.userId, 'REPORT_CREATED', 'DailyReport', report.id);
  await notifyRoles(m.projectId, ['OWNER', 'ADMIN', 'GUEST'], { kind: 'REPORT_CREATED', title: 'Rapport du jour', body: input.summary.slice(0, 140), entity: 'DailyReport', entityId: report.id }, m.userId);
  response.status(201).json({ data: { ...report, photoUrls: await mediaUrls(report.photos) } });
}));

// Photo journal ------------------------------------------------------------

workRouter.get('/photos', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const paging = page(request, 60);
  const stage = typeof request.query.stage === 'string' && request.query.stage ? request.query.stage : undefined;
  const photos = await prisma.projectPhoto.findMany({ where: { projectId: m.projectId, ...(stage ? { stage } : {}) }, include: { author: person }, orderBy: [{ takenAt: 'desc' }, { id: 'desc' }], ...paging });
  const data = await Promise.all(photos.map(async (p) => ({ ...p, url: await mediaUrl(p.key) })));
  response.json({ data, nextCursor: nextCursor(photos, paging.take) });
}));

workRouter.post('/photos', asyncHandler(async (request, response) => {
  const m = requireRole(request, [...FIELD_ROLES, 'WORKER']);
  const input = z.object({
    key: keyIn(projectPrefix(m.projectId)),
    caption: optionalText(300),
    stage: optionalText(120),
    latitude: latitude.optional(),
    longitude: longitude.optional(),
    takenAt: date.optional(),
  }).parse(request.body);
  const photo = await prisma.projectPhoto.create({ data: { projectId: m.projectId, authorId: m.userId, ...input }, include: { author: person } });
  await audit(m.projectId, m.userId, 'PHOTO_ADDED', 'ProjectPhoto', photo.id);
  response.status(201).json({ data: { ...photo, url: await mediaUrl(photo.key) } });
}));

workRouter.delete('/photos/:photoId', asyncHandler(async (request, response) => {
  const m = member(request);
  const photo = await prisma.projectPhoto.findFirst({ where: { id: param(request, 'photoId'), projectId: m.projectId } });
  if (!photo) throw new AppError(404, 'PHOTO_NOT_FOUND', 'Photo introuvable.');
  if (photo.authorId !== m.userId && !MANAGERS.includes(m.role)) throw new AppError(403, 'ROLE_FORBIDDEN', 'Seul l’auteur de la photo peut la retirer.');
  await prisma.projectPhoto.delete({ where: { id: photo.id } });
  await audit(m.projectId, m.userId, 'PHOTO_DELETED', 'ProjectPhoto', photo.id);
  response.status(204).end();
}));

// Stock --------------------------------------------------------------------

workRouter.get('/stock', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const items = await prisma.stockItem.findMany({ where: { projectId: m.projectId }, orderBy: { name: 'asc' } });
  response.json({ data: items.map((i) => ({ ...i, low: i.quantity <= i.minStock })) });
}));

const stockFields = { name: text(2, 120), unit: text(1, 30), minStock: z.number().int().min(0).max(10_000_000) };

workRouter.post('/stock', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object({ ...stockFields, minStock: stockFields.minStock.default(0), quantity: z.number().int().min(0).max(10_000_000).default(0) }).parse(request.body);
  const item = await prisma.stockItem.create({ data: { projectId: m.projectId, ...input } });
  await audit(m.projectId, m.userId, 'STOCK_CREATED', 'StockItem', item.id, { name: item.name, quantity: item.quantity });
  response.status(201).json({ data: { ...item, low: item.quantity <= item.minStock } });
}));

workRouter.patch('/stock/:itemId', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object(stockFields).partial().parse(request.body);
  const item = await prisma.stockItem.findFirst({ where: { id: param(request, 'itemId'), projectId: m.projectId } });
  if (!item) throw new AppError(404, 'STOCK_NOT_FOUND', 'Article introuvable.');
  const updated = await prisma.stockItem.update({ where: { id: item.id }, data: input });
  response.json({ data: { ...updated, low: updated.quantity <= updated.minStock } });
}));

/** Material in (delivery) or out (used on site). */
workRouter.post('/stock/:itemId/movements', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object({ delta: z.number().int().min(-10_000_000).max(10_000_000).refine((v) => v !== 0, 'La quantité ne peut pas être nulle.'), note: optionalText(300) }).parse(request.body);
  const itemId = param(request, 'itemId');
  const { count } = await prisma.stockItem.updateMany({ where: { id: itemId, projectId: m.projectId, ...(input.delta < 0 ? { quantity: { gte: -input.delta } } : {}) }, data: { quantity: { increment: input.delta } } });
  const item = await prisma.stockItem.findFirst({ where: { id: itemId, projectId: m.projectId } });
  if (!item) throw new AppError(404, 'STOCK_NOT_FOUND', 'Article introuvable.');
  if (!count) throw new AppError(409, 'STOCK_TOO_LOW', `Il ne reste que ${item.quantity} ${item.unit} de ${item.name}.`);
  await audit(m.projectId, m.userId, input.delta > 0 ? 'STOCK_IN' : 'STOCK_OUT', 'StockItem', item.id, { delta: input.delta, quantity: item.quantity, ...(input.note ? { note: input.note } : {}) });
  const wasLow = item.quantity - input.delta <= item.minStock;
  if (item.quantity <= item.minStock && !wasLow) await notifyRoles(m.projectId, SITE_ROLES, { kind: 'STOCK_LOW', title: 'Stock bas', body: `${item.name} : il reste ${item.quantity} ${item.unit}.`, entity: 'StockItem', entityId: item.id }, m.userId);
  response.json({ data: { ...item, low: item.quantity <= item.minStock } });
}));

// Material orders (they carry amounts: for those who see the money) ---------

const orderStatus = z.enum(['ORDERED', 'CONFIRMED', 'DELIVERED', 'RECEIVED', 'DISCREPANCY']);

workRouter.get('/orders', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  const status = orderStatus.optional().parse(request.query.status || undefined);
  response.json({ data: await prisma.materialOrder.findMany({ where: { projectId: m.projectId, ...(status ? { status } : {}) }, orderBy: { createdAt: 'desc' }, take: 200 }) });
}));

workRouter.post('/orders', asyncHandler(async (request, response) => {
  const m = requireRole(request, MONEY_ROLES);
  const input = z.object({ title: text(2, 160), supplier: text(2, 120), amount, quantity: z.number().int().positive().max(10_000_000).optional(), expectedAt: date.optional() }).parse(request.body);
  const order = await prisma.materialOrder.create({ data: { projectId: m.projectId, ...input } });
  await audit(m.projectId, m.userId, 'ORDER_CREATED', 'MaterialOrder', order.id, { amount: order.amount });
  await notifyRoles(m.projectId, ['OWNER', 'ADMIN'], { kind: 'ORDER_CREATED', title: 'Commande passée', body: `${order.title} chez ${order.supplier}, ${fcfa(order.amount)}`, entity: 'MaterialOrder', entityId: order.id }, m.userId);
  response.status(201).json({ data: order });
}));

workRouter.patch('/orders/:orderId', asyncHandler(async (request, response) => {
  const m = requireRole(request, MONEY_ROLES);
  const input = z.object({
    status: orderStatus,
    discrepancy: optionalText(500),
    /** On receipt, what enters the stock. */
    stock: z.object({ name: text(2, 120), unit: text(1, 30), quantity: z.number().int().positive().max(10_000_000) }).optional(),
  }).parse(request.body);
  const order = await prisma.materialOrder.findFirst({ where: { id: param(request, 'orderId'), projectId: m.projectId } });
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Commande introuvable.');
  if (order.status === 'RECEIVED') throw new AppError(409, 'ORDER_CLOSED', 'Cette commande est déjà réceptionnée.');
  if (input.status === 'DISCREPANCY' && !input.discrepancy) throw new AppError(400, 'NOTE_REQUIRED', 'Décrivez l’écart constaté à la livraison.');
  const updated = await prisma.$transaction(async (tx) => {
    const saved = await tx.materialOrder.update({
      where: { id: order.id },
      data: { status: input.status, discrepancy: input.status === 'DISCREPANCY' ? input.discrepancy : null, ...(input.status === 'RECEIVED' ? { receivedAt: new Date() } : {}) },
    });
    if (input.status === 'RECEIVED' && input.stock) {
      await tx.stockItem.upsert({
        where: { projectId_name: { projectId: m.projectId, name: input.stock.name } },
        create: { projectId: m.projectId, name: input.stock.name, unit: input.stock.unit, quantity: input.stock.quantity },
        update: { quantity: { increment: input.stock.quantity } },
      });
    }
    return saved;
  });
  await audit(m.projectId, m.userId, `ORDER_${input.status}`, 'MaterialOrder', order.id, input.discrepancy ? { discrepancy: input.discrepancy } : undefined);
  if (input.status === 'DISCREPANCY') await notifyRoles(m.projectId, ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'ACCOUNTANT'], { kind: 'ORDER_DISCREPANCY', title: 'Écart à la livraison', body: `${order.title} : ${input.discrepancy}`, entity: 'MaterialOrder', entityId: order.id }, m.userId);
  response.json({ data: updated });
}));
