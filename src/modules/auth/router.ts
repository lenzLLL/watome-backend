import { Router } from 'express';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { requireAuth } from '../../common/middleware/auth.js';

export const authRouter = Router();

authRouter.post('/session', requireAuth, asyncHandler(async (request, response) => {
  const user = await prisma.user.findUnique({
    where: { id: request.userId },
    select: { id: true, email: true, phone: true, name: true, photoUrl: true, createdAt: true },
  });
  if (!user) throw new AppError(401, 'USER_NOT_FOUND', 'Compte Watome introuvable.');
  response.setHeader('Cache-Control', 'no-store');
  response.json({ data: { user } });
}));

authRouter.get('/me', requireAuth, asyncHandler(async (request, response) => {
  const user = await prisma.user.findUnique({
    where: { id: request.userId },
    select: { id: true, email: true, phone: true, name: true, photoUrl: true, createdAt: true },
  });
  if (!user) throw new AppError(401, 'USER_NOT_FOUND', 'Compte Watome introuvable.');
  response.setHeader('Cache-Control', 'no-store');
  response.json({ data: user });
}));

authRouter.post('/logout', requireAuth, (_request, response) => response.status(204).end());