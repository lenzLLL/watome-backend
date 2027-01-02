import { prisma } from '../../lib/prisma.js';

/** The site's money: what was received, spent, and what is left in the site's cash. */
export async function cashOf(projectId: string, budget: number) {
  const [received, awaiting, approved, pending, requests] = await Promise.all([
    prisma.fundTransfer.aggregate({ where: { projectId, status: 'RECEIVED' }, _sum: { amount: true } }),
    prisma.fundTransfer.aggregate({ where: { projectId, status: { in: ['SENT', 'DISPUTED'] } }, _sum: { amount: true }, _count: true }),
    prisma.expense.aggregate({ where: { projectId, status: 'APPROVED' }, _sum: { amount: true } }),
    prisma.expense.aggregate({ where: { projectId, status: { in: ['PENDING', 'NEEDS_INFO'] } }, _sum: { amount: true }, _count: true }),
    prisma.fundRequest.aggregate({ where: { projectId, status: 'PENDING' }, _sum: { amount: true }, _count: true }),
  ]);
  const inCash = received._sum.amount ?? 0;
  const spent = approved._sum.amount ?? 0;
  const waiting = pending._sum.amount ?? 0;
  const sent = awaiting._sum.amount ?? 0;
  return {
    budget,
    received: inCash,
    spent,
    pendingExpenses: { amount: waiting, count: pending._count },
    // Money spent on site leaves the cash when it is paid, before the owner validates it.
    onSite: inCash - spent - waiting,
    awaitingReceipt: { amount: sent, count: awaiting._count },
    fundRequests: { amount: requests._sum.amount ?? 0, count: requests._count },
    leftToFund: Math.max(0, budget - inCash - sent),
  };
}
