import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { amount, date, keyIn, nextCursor, optionalText, page, param, projectPrefix, text } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { mediaUrl } from '../../lib/storage.js';
import { fcfa, notify, notifyRoles } from '../notifications/service.js';
import { activeMember, FINANCE_DECIDERS, MONEY_ROLES, requireMoney, requireRole } from './access.js';
import { cashOf } from './cash.js';

/** Expenses, transfers to the site, requests for money, invoices and payments. */
export const moneyRouter = Router({ mergeParams: true });

const person = { select: { id: true, name: true, photoUrl: true } } as const;

// Expenses -----------------------------------------------------------------

const expenseStatus = z.enum(['PENDING', 'NEEDS_INFO', 'APPROVED', 'REJECTED']);

async function expenseView<T extends { receiptUrl: string | null }>(expense: T) {
  // The column keeps the stored file; the app receives a link to read it.
  return { ...expense, receiptKey: expense.receiptUrl, receiptUrl: await mediaUrl(expense.receiptUrl) };
}

moneyRouter.get('/expenses', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  const status = expenseStatus.optional().parse(request.query.status || undefined);
  const paging = page(request, 50);
  const rows = await prisma.expense.findMany({ where: { projectId: m.projectId, ...(status ? { status } : {}) }, include: { creator: person, reviewer: person }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...paging });
  response.json({ data: await Promise.all(rows.map(expenseView)), nextCursor: nextCursor(rows, paging.take) });
}));

moneyRouter.post('/expenses', asyncHandler(async (request, response) => {
  const m = requireRole(request, MONEY_ROLES);
  const input = z.object({ title: text(2, 160), amount, supplier: optionalText(120), receiptKey: keyIn(projectPrefix(m.projectId)).optional() }).parse(request.body);
  // Those who decide on the money do not wait for their own validation.
  const decides = FINANCE_DECIDERS.includes(m.role);
  const expense = await prisma.expense.create({
    data: {
      projectId: m.projectId,
      creatorId: m.userId,
      title: input.title,
      amount: input.amount,
      supplier: input.supplier ?? null,
      receiptUrl: input.receiptKey ?? null,
      ...(decides ? { status: 'APPROVED', reviewerId: m.userId, reviewedAt: new Date() } : {}),
    },
    include: { creator: person, reviewer: person },
  });
  await audit(m.projectId, m.userId, 'EXPENSE_CREATED', 'Expense', expense.id, { amount: expense.amount, status: expense.status });
  if (!decides) await notifyRoles(m.projectId, FINANCE_DECIDERS, { kind: 'EXPENSE_TO_REVIEW', title: 'Dépense à valider', body: `${expense.title}, ${fcfa(expense.amount)}`, entity: 'Expense', entityId: expense.id }, m.userId);
  response.status(201).json({ data: await expenseView(expense) });
}));

moneyRouter.patch('/expenses/:expenseId/review', asyncHandler(async (request, response) => {
  const m = requireRole(request, FINANCE_DECIDERS);
  const input = z.object({ decision: z.enum(['APPROVED', 'REJECTED', 'NEEDS_INFO']), note: optionalText(1000) }).parse(request.body);
  if (input.decision !== 'APPROVED' && !input.note) throw new AppError(400, 'NOTE_REQUIRED', input.decision === 'REJECTED' ? 'Dites pourquoi la dépense est refusée.' : 'Dites ce qu’il manque.');
  const expense = await prisma.expense.findFirst({ where: { id: param(request, 'expenseId'), projectId: m.projectId } });
  if (!expense) throw new AppError(404, 'EXPENSE_NOT_FOUND', 'Dépense introuvable.');
  if (expense.creatorId === m.userId) throw new AppError(403, 'SELF_REVIEW', 'Une autre personne doit valider votre dépense.');
  const { count } = await prisma.expense.updateMany({
    where: { id: expense.id, status: { in: ['PENDING', 'NEEDS_INFO'] } },
    data: { status: input.decision, reviewerId: m.userId, reviewNote: input.note ?? null, reviewedAt: new Date() },
  });
  if (!count) throw new AppError(409, 'EXPENSE_ALREADY_REVIEWED', 'Cette dépense a déjà été traitée.');
  await audit(m.projectId, m.userId, `EXPENSE_${input.decision}`, 'Expense', expense.id, input.note ? { note: input.note } : undefined);
  const title = { APPROVED: 'Dépense validée', REJECTED: 'Dépense refusée', NEEDS_INFO: 'Précision demandée' }[input.decision];
  await notify([expense.creatorId], { kind: `EXPENSE_${input.decision}`, title, body: `${expense.title}, ${fcfa(expense.amount)}${input.note ? ` : ${input.note}` : ''}`, projectId: m.projectId, entity: 'Expense', entityId: expense.id }, m.userId);
  const updated = await prisma.expense.findUniqueOrThrow({ where: { id: expense.id }, include: { creator: person, reviewer: person } });
  response.json({ data: await expenseView(updated) });
}));

/** The person who spent answers the question of the one who validates. */
moneyRouter.post('/expenses/:expenseId/reply', asyncHandler(async (request, response) => {
  const m = requireRole(request, MONEY_ROLES);
  const input = z.object({ note: text(2, 1000), receiptKey: keyIn(projectPrefix(m.projectId)).optional() }).parse(request.body);
  const expense = await prisma.expense.findFirst({ where: { id: param(request, 'expenseId'), projectId: m.projectId } });
  if (!expense) throw new AppError(404, 'EXPENSE_NOT_FOUND', 'Dépense introuvable.');
  if (expense.creatorId !== m.userId) throw new AppError(403, 'NOT_YOURS', 'Seule la personne qui a fait la dépense peut répondre.');
  if (expense.status !== 'NEEDS_INFO') throw new AppError(409, 'NO_QUESTION', 'Aucune précision n’est demandée sur cette dépense.');
  const updated = await prisma.expense.update({ where: { id: expense.id }, data: { status: 'PENDING', ...(input.receiptKey ? { receiptUrl: input.receiptKey } : {}) }, include: { creator: person, reviewer: person } });
  await audit(m.projectId, m.userId, 'EXPENSE_REPLIED', 'Expense', expense.id, { note: input.note });
  const message = { kind: 'EXPENSE_REPLIED', title: 'Réponse sur une dépense', body: `${expense.title} : ${input.note}`, entity: 'Expense', entityId: expense.id };
  if (expense.reviewerId) await notify([expense.reviewerId], { ...message, projectId: m.projectId }, m.userId);
  else await notifyRoles(m.projectId, FINANCE_DECIDERS, message, m.userId);
  response.json({ data: await expenseView(updated) });
}));

// Transfers: the owner sends money, the person who receives it confirms ----

moneyRouter.get('/transfers', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  const rows = await prisma.fundTransfer.findMany({ where: { projectId: m.projectId }, include: { sender: person, receiver: person, fundRequest: { select: { id: true, reason: true } } }, orderBy: { createdAt: 'desc' }, take: 200 });
  response.json({ data: rows.map((t) => ({ ...t, canConfirm: t.status !== 'RECEIVED' && t.receiverId === m.userId })) });
}));

moneyRouter.post('/transfers', asyncHandler(async (request, response) => {
  const m = requireRole(request, FINANCE_DECIDERS);
  const input = z.object({ amount, channel: text(2, 40), reference: optionalText(80), note: optionalText(500), receiverId: z.string().min(1), fundRequestId: z.string().min(1).optional() }).parse(request.body);
  if (input.receiverId === m.userId) throw new AppError(400, 'SELF_TRANSFER', 'Choisissez la personne qui reçoit l’argent sur le chantier.');
  await activeMember(m.projectId, input.receiverId, MONEY_ROLES);
  const transfer = await prisma.$transaction(async (tx) => {
    if (input.fundRequestId) {
      const answered = await tx.fundRequest.updateMany({ where: { id: input.fundRequestId, projectId: m.projectId, status: 'PENDING' }, data: { status: 'SENT', decidedById: m.userId, decidedAt: new Date() } });
      if (!answered.count) throw new AppError(409, 'REQUEST_CLOSED', 'Cette demande de fonds est déjà traitée.');
    }
    const created = await tx.fundTransfer.create({
      data: { projectId: m.projectId, senderId: m.userId, receiverId: input.receiverId, amount: input.amount, channel: input.channel, reference: input.reference ?? null, note: input.note ?? null },
      include: { sender: person, receiver: person },
    });
    if (input.fundRequestId) await tx.fundRequest.update({ where: { id: input.fundRequestId }, data: { transferId: created.id } });
    return created;
  });
  await audit(m.projectId, m.userId, 'FUNDS_SENT', 'FundTransfer', transfer.id, { amount: transfer.amount, channel: transfer.channel });
  await notify([input.receiverId], { kind: 'FUNDS_SENT', title: 'Fonds envoyés', body: `${transfer.sender.name} vous a envoyé ${fcfa(transfer.amount)} (${transfer.channel}). Confirmez quand vous les avez reçus.`, projectId: m.projectId, entity: 'FundTransfer', entityId: transfer.id }, m.userId);
  response.status(201).json({ data: transfer });
}));

moneyRouter.post('/transfers/:transferId/confirm', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  const input = z.object({ received: z.boolean(), note: optionalText(500) }).parse(request.body);
  const transfer = await prisma.fundTransfer.findFirst({ where: { id: param(request, 'transferId'), projectId: m.projectId } });
  if (!transfer) throw new AppError(404, 'TRANSFER_NOT_FOUND', 'Envoi introuvable.');
  // Only the person the money was sent to can say it arrived.
  const receiver = transfer.receiverId ? transfer.receiverId === m.userId : transfer.senderId !== m.userId && MONEY_ROLES.includes(m.role);
  if (!receiver) throw new AppError(403, 'NOT_RECEIVER', 'Seule la personne qui a reçu l’argent peut confirmer la réception.');
  if (transfer.status === 'RECEIVED') throw new AppError(409, 'ALREADY_RECEIVED', 'La réception de cet envoi est déjà confirmée.');
  if (!input.received && !input.note) throw new AppError(400, 'NOTE_REQUIRED', 'Dites ce qui ne va pas avec cet envoi.');
  const updated = await prisma.fundTransfer.update({
    where: { id: transfer.id },
    data: input.received ? { status: 'RECEIVED', confirmedAt: new Date(), receiverId: m.userId } : { status: 'DISPUTED', note: [transfer.note, `Réception contestée : ${input.note}`].filter(Boolean).join('\n') },
    include: { sender: person, receiver: person },
  });
  await audit(m.projectId, m.userId, input.received ? 'FUNDS_RECEIVED' : 'FUNDS_DISPUTED', 'FundTransfer', transfer.id, input.note ? { note: input.note } : undefined);
  await notify([transfer.senderId], {
    kind: input.received ? 'FUNDS_RECEIVED' : 'FUNDS_DISPUTED',
    title: input.received ? 'Fonds reçus' : 'Problème sur un envoi',
    body: input.received ? `${fcfa(transfer.amount)} bien reçus sur le chantier.` : `${fcfa(transfer.amount)} : ${input.note}`,
    projectId: m.projectId,
    entity: 'FundTransfer',
    entityId: transfer.id,
  }, m.userId);
  response.json({ data: updated });
}));

// Requests for money -------------------------------------------------------

moneyRouter.get('/fund-requests', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  response.json({ data: await prisma.fundRequest.findMany({ where: { projectId: m.projectId }, include: { requester: person, transfer: true }, orderBy: { createdAt: 'desc' }, take: 200 }) });
}));

moneyRouter.post('/fund-requests', asyncHandler(async (request, response) => {
  const m = requireRole(request, MONEY_ROLES);
  const input = z.object({ amount, reason: text(3, 500), neededAt: date.optional() }).parse(request.body);
  const created = await prisma.fundRequest.create({ data: { projectId: m.projectId, requesterId: m.userId, ...input }, include: { requester: person } });
  await audit(m.projectId, m.userId, 'FUND_REQUEST_CREATED', 'FundRequest', created.id, { amount: created.amount });
  await notifyRoles(m.projectId, FINANCE_DECIDERS, { kind: 'FUND_REQUEST', title: 'Demande de fonds', body: `${created.requester.name} demande ${fcfa(created.amount)} : ${created.reason}`, entity: 'FundRequest', entityId: created.id }, m.userId);
  response.status(201).json({ data: created });
}));

moneyRouter.post('/fund-requests/:requestId/refuse', asyncHandler(async (request, response) => {
  const m = requireRole(request, FINANCE_DECIDERS);
  const input = z.object({ note: text(2, 500) }).parse(request.body);
  const found = await prisma.fundRequest.findFirst({ where: { id: param(request, 'requestId'), projectId: m.projectId } });
  if (!found) throw new AppError(404, 'REQUEST_NOT_FOUND', 'Demande introuvable.');
  if (found.requesterId === m.userId) throw new AppError(403, 'SELF_REVIEW', 'Une autre personne doit répondre à votre demande.');
  const { count } = await prisma.fundRequest.updateMany({ where: { id: found.id, status: 'PENDING' }, data: { status: 'REFUSED', decidedById: m.userId, decisionNote: input.note, decidedAt: new Date() } });
  if (!count) throw new AppError(409, 'REQUEST_CLOSED', 'Cette demande de fonds est déjà traitée.');
  await audit(m.projectId, m.userId, 'FUND_REQUEST_REFUSED', 'FundRequest', found.id, { note: input.note });
  await notify([found.requesterId], { kind: 'FUND_REQUEST_REFUSED', title: 'Demande de fonds refusée', body: `${fcfa(found.amount)} : ${input.note}`, projectId: m.projectId, entity: 'FundRequest', entityId: found.id }, m.userId);
  response.json({ data: await prisma.fundRequest.findUniqueOrThrow({ where: { id: found.id } }) });
}));

// Invoices and payments ----------------------------------------------------

moneyRouter.get('/invoices', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  const rows = await prisma.invoice.findMany({ where: { projectId: m.projectId }, include: { payments: true }, orderBy: { createdAt: 'desc' }, take: 200 });
  const data = await Promise.all(rows.map(async (invoice) => {
    const paid = invoice.payments.reduce((sum, p) => sum + p.amount, 0);
    return { ...invoice, paid, left: Math.max(0, invoice.amount - paid), fileUrl: await mediaUrl(invoice.fileKey) };
  }));
  response.json({ data });
}));

moneyRouter.post('/invoices', asyncHandler(async (request, response) => {
  const m = requireRole(request, MONEY_ROLES);
  const input = z.object({ supplier: text(2, 120), number: optionalText(60), amount, dueAt: date.optional(), orderId: z.string().min(1).optional(), fileKey: keyIn(projectPrefix(m.projectId)).optional(), note: optionalText(500) }).parse(request.body);
  if (input.orderId && !(await prisma.materialOrder.count({ where: { id: input.orderId, projectId: m.projectId } }))) throw new AppError(400, 'ORDER_NOT_FOUND', 'Commande introuvable.');
  const invoice = await prisma.invoice.create({ data: { projectId: m.projectId, createdById: m.userId, ...input } });
  await audit(m.projectId, m.userId, 'INVOICE_CREATED', 'Invoice', invoice.id, { amount: invoice.amount });
  await notifyRoles(m.projectId, FINANCE_DECIDERS, { kind: 'INVOICE_CREATED', title: 'Nouvelle facture', body: `${invoice.supplier}, ${fcfa(invoice.amount)}`, entity: 'Invoice', entityId: invoice.id }, m.userId);
  response.status(201).json({ data: invoice });
}));

moneyRouter.patch('/invoices/:invoiceId', asyncHandler(async (request, response) => {
  const m = requireRole(request, FINANCE_DECIDERS);
  const input = z.object({ status: z.enum(['PENDING', 'HELD', 'RECONCILED']), note: optionalText(500) }).parse(request.body);
  if (input.status === 'HELD' && !input.note) throw new AppError(400, 'NOTE_REQUIRED', 'Dites pourquoi la facture est bloquée.');
  const invoice = await prisma.invoice.findFirst({ where: { id: param(request, 'invoiceId'), projectId: m.projectId } });
  if (!invoice) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Facture introuvable.');
  const updated = await prisma.invoice.update({ where: { id: invoice.id }, data: { status: input.status, ...(input.note ? { note: input.note } : {}) } });
  await audit(m.projectId, m.userId, `INVOICE_${input.status}`, 'Invoice', invoice.id, input.note ? { note: input.note } : undefined);
  response.json({ data: updated });
}));

moneyRouter.get('/payments', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  response.json({ data: await prisma.payment.findMany({ where: { projectId: m.projectId }, include: { invoice: { select: { id: true, supplier: true, number: true } } }, orderBy: { paidAt: 'desc' }, take: 200 }) });
}));

moneyRouter.post('/payments', asyncHandler(async (request, response) => {
  const m = requireRole(request, FINANCE_DECIDERS);
  const input = z.object({ invoiceId: z.string().min(1).optional(), payee: text(2, 120), amount, means: text(2, 40), reference: optionalText(80), paidAt: date.optional() }).parse(request.body);
  const payment = await prisma.$transaction(async (tx) => {
    const created = await tx.payment.create({ data: { projectId: m.projectId, recordedById: m.userId, ...input } });
    if (input.invoiceId) {
      const invoice = await tx.invoice.findFirst({ where: { id: input.invoiceId, projectId: m.projectId }, include: { payments: true } });
      if (!invoice) throw new AppError(400, 'INVOICE_NOT_FOUND', 'Facture introuvable.');
      const paid = invoice.payments.reduce((sum, p) => sum + p.amount, 0);
      if (paid >= invoice.amount && invoice.status !== 'RECONCILED') await tx.invoice.update({ where: { id: invoice.id }, data: { status: 'PAID' } });
    }
    return created;
  });
  await audit(m.projectId, m.userId, 'PAYMENT_RECORDED', 'Payment', payment.id, { amount: payment.amount, payee: payment.payee });
  response.status(201).json({ data: payment });
}));

// The site's cash ----------------------------------------------------------

moneyRouter.get('/cash', asyncHandler(async (request, response) => {
  const m = requireMoney(request);
  const [summary, transfers, expenses] = await Promise.all([
    cashOf(m.projectId, m.project.budget),
    prisma.fundTransfer.findMany({ where: { projectId: m.projectId }, include: { sender: person, receiver: person }, orderBy: { createdAt: 'desc' }, take: 50 }),
    prisma.expense.findMany({ where: { projectId: m.projectId, status: { not: 'REJECTED' } }, include: { creator: person }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ]);
  const movements = [
    ...transfers.map((t) => ({ kind: 'IN' as const, id: t.id, amount: t.amount, label: `Envoi de ${t.sender.name}`, status: t.status, at: t.createdAt, canConfirm: t.status !== 'RECEIVED' && t.receiverId === m.userId })),
    ...expenses.map((e) => ({ kind: 'OUT' as const, id: e.id, amount: e.amount, label: e.title, status: e.status, at: e.createdAt, canConfirm: false })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 60);
  response.json({ data: { ...summary, movements } });
}));
