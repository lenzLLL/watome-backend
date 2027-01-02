import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { amountOrZero, dateOfDay, day, monthRange, optionalText, param, period, phone, text } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { notifyRoles } from '../notifications/service.js';
import { canSeeMoney, FOLLOWERS, MANAGERS, requireMoney, requireRole, SITE_ROLES } from './access.js';

/** The people on site without a Watome account, and the daily attendance. */
export const teamRouter = Router({ mergeParams: true });

const presence = z.enum(['PRESENT', 'LATE', 'ABSENT', 'HALF_DAY']);
const workerFields = { name: text(2, 120), trade: text(2, 80), phone: phone.optional(), kind: z.enum(['LEAD', 'WORKER', 'SUBCONTRACTOR']), dailyRate: amountOrZero };

teamRouter.get('/workers', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const all = request.query.all === '1';
  const workers = await prisma.worker.findMany({ where: { projectId: m.projectId, ...(all ? {} : { active: true }) }, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
  const seeMoney = canSeeMoney(m);
  response.json({ data: workers.map((w) => ({ ...w, dailyRate: seeMoney ? w.dailyRate : null })) });
}));

teamRouter.post('/workers', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object({ ...workerFields, kind: workerFields.kind.default('WORKER'), dailyRate: workerFields.dailyRate.default(0) }).parse(request.body);
  const worker = await prisma.worker.create({ data: { projectId: m.projectId, ...input } });
  await audit(m.projectId, m.userId, 'WORKER_ADDED', 'Worker', worker.id, { name: worker.name, trade: worker.trade });
  response.status(201).json({ data: worker });
}));

teamRouter.patch('/workers/:workerId', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const input = z.object({ ...workerFields, active: z.boolean() }).partial().parse(request.body);
  const worker = await prisma.worker.findFirst({ where: { id: param(request, 'workerId'), projectId: m.projectId } });
  if (!worker) throw new AppError(404, 'WORKER_NOT_FOUND', 'Personne introuvable.');
  const updated = await prisma.worker.update({ where: { id: worker.id }, data: input });
  await audit(m.projectId, m.userId, input.active === false ? 'WORKER_REMOVED' : 'WORKER_UPDATED', 'Worker', worker.id);
  response.json({ data: updated });
}));

// Attendance ---------------------------------------------------------------

async function dayView(projectId: string, value: string) {
  const [attendance, workers] = await Promise.all([
    prisma.attendanceDay.findUnique({ where: { projectId_date: { projectId, date: dateOfDay(value) } }, include: { entries: true } }),
    prisma.worker.findMany({ where: { projectId, active: true }, orderBy: { name: 'asc' } }),
  ]);
  const entries = new Map((attendance?.entries ?? []).map((e) => [e.workerId, e]));
  const lines = workers.map((w) => {
    const entry = entries.get(w.id);
    return { worker: { id: w.id, name: w.name, trade: w.trade, kind: w.kind }, status: entry?.status ?? null, arrival: entry?.arrival ?? null, note: entry?.note ?? null };
  });
  const count = (s: string) => lines.filter((l) => l.status === s).length;
  return {
    date: value,
    validatedAt: attendance?.validatedAt ?? null,
    validatedById: attendance?.validatedById ?? null,
    lines,
    totals: { workers: lines.length, present: count('PRESENT'), late: count('LATE'), halfDay: count('HALF_DAY'), absent: count('ABSENT'), unmarked: lines.filter((l) => !l.status).length },
  };
}

teamRouter.get('/attendance/:date', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const value = day.parse(param(request, 'date'));
  response.json({ data: await dayView(m.projectId, value) });
}));

teamRouter.put('/attendance/:date', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const value = day.parse(param(request, 'date'));
  const input = z.object({
    entries: z.array(z.object({ workerId: z.string().min(1), status: presence, arrival: z.string().regex(/^\d{1,2}:\d{2}$/, 'Heure au format 7:30.').optional(), note: optionalText(300) })).min(1).max(500),
  }).parse(request.body);
  const ids = [...new Set(input.entries.map((e) => e.workerId))];
  const known = await prisma.worker.count({ where: { id: { in: ids }, projectId: m.projectId } });
  if (known !== ids.length) throw new AppError(400, 'WORKER_NOT_FOUND', 'Une des personnes ne fait pas partie de ce chantier.');
  const existing = await prisma.attendanceDay.findUnique({ where: { projectId_date: { projectId: m.projectId, date: dateOfDay(value) } } });
  // Once validated, a day changes only by the site's managers.
  if (existing?.validatedAt && !MANAGERS.includes(m.role)) throw new AppError(409, 'DAY_VALIDATED', 'Le pointage de ce jour est déjà validé.');
  await prisma.$transaction(async (tx) => {
    const attendance = existing ?? (await tx.attendanceDay.create({ data: { projectId: m.projectId, date: dateOfDay(value) } }));
    for (const e of input.entries) {
      const data = { status: e.status, arrival: e.arrival ?? null, note: e.note ?? null };
      await tx.attendanceEntry.upsert({ where: { dayId_workerId: { dayId: attendance.id, workerId: e.workerId } }, create: { dayId: attendance.id, workerId: e.workerId, ...data }, update: data });
    }
  });
  await audit(m.projectId, m.userId, 'ATTENDANCE_RECORDED', 'AttendanceDay', value, { entries: input.entries.length });
  response.json({ data: await dayView(m.projectId, value) });
}));

teamRouter.post('/attendance/:date/validate', asyncHandler(async (request, response) => {
  const m = requireRole(request, SITE_ROLES);
  const value = day.parse(param(request, 'date'));
  const attendance = await prisma.attendanceDay.findUnique({ where: { projectId_date: { projectId: m.projectId, date: dateOfDay(value) } } });
  if (!attendance) throw new AppError(409, 'DAY_EMPTY', 'Pointez au moins une personne avant de valider la journée.');
  await prisma.attendanceDay.update({ where: { id: attendance.id }, data: { validatedById: m.userId, validatedAt: new Date() } });
  const view = await dayView(m.projectId, value);
  await audit(m.projectId, m.userId, 'ATTENDANCE_VALIDATED', 'AttendanceDay', attendance.id, view.totals);
  const here = view.totals.present + view.totals.late + view.totals.halfDay;
  await notifyRoles(m.projectId, ['OWNER', 'ADMIN'], { kind: 'ATTENDANCE_VALIDATED', title: 'Pointage validé', body: `${value} : ${here} présents sur ${view.totals.workers}.`, entity: 'AttendanceDay', entityId: attendance.id }, m.userId);
  response.json({ data: view });
}));

/** What each person worked in a month, and what it costs. */
teamRouter.get('/attendance-summary', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  const month = period.parse(request.query.period);
  const { from, to } = monthRange(month);
  const [workers, entries] = await Promise.all([
    prisma.worker.findMany({ where: { projectId: m.projectId }, orderBy: { name: 'asc' } }),
    prisma.attendanceEntry.findMany({ where: { day: { projectId: m.projectId, date: { gte: from, lt: to } } }, select: { workerId: true, status: true } }),
  ]);
  const lines = workers.map((w) => {
    const mine = entries.filter((e) => e.workerId === w.id);
    const count = (s: string) => mine.filter((e) => e.status === s).length;
    const days = count('PRESENT') + count('LATE') + count('HALF_DAY') / 2;
    return { worker: { id: w.id, name: w.name, trade: w.trade, kind: w.kind, dailyRate: w.dailyRate }, present: count('PRESENT'), late: count('LATE'), halfDay: count('HALF_DAY'), absent: count('ABSENT'), days, due: Math.round(days * w.dailyRate) };
  }).filter((l) => l.days > 0 || l.absent > 0);
  response.json({ data: { period: month, lines, total: lines.reduce((sum, l) => sum + l.due, 0) } });
}));
