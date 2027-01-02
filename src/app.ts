import { createHash } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { RequestHandler } from 'express';
import { env } from './config/env.js';
import { authRouter } from './modules/auth/router.js';
import { meRouter } from './modules/me/router.js';
import { invitationsRouter } from './modules/invitations/router.js';
import { organisationsRouter } from './modules/organisations/router.js';
import { projectsRouter } from './modules/projects/router.js';
import { propertiesRouter } from './modules/properties/router.js';
import { uploadsRouter } from './modules/uploads/router.js';
import { listingsRouter } from './modules/listings/router.js';
import { servicesRouter } from './modules/services/router.js';
import { errorHandler, notFound } from './common/middleware/errors.js';

export const app = express();
export default app;
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Helmet's conditional ESM/CommonJS typings are exposed as a module namespace
// by some TypeScript NodeNext builds, even though the ESM default export is callable.
const createHelmetMiddleware = helmet as unknown as () => RequestHandler;
app.use(createHelmetMiddleware());
app.use(cors({ origin(origin, callback) { if (!origin || env.appOrigins.includes(origin)) callback(null, true); else callback(new Error('CORS origin denied')); }, credentials: false, maxAge: 86400 }));
app.use(express.json({ limit: '1mb' }));

// Many phones share one address behind a mobile operator: the address gets a wide
// allowance, each signed-in person a tighter one.
const skip = () => env.NODE_ENV === 'test';
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 5000, standardHeaders: 'draft-8', legacyHeaders: false, skip, keyGenerator: (request) => ipKeyGenerator(request.ip ?? '') }));
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1500,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: (request) => skip() || !request.header('authorization'),
  keyGenerator: (request) => `t:${createHash('sha256').update(request.header('authorization') ?? '').digest('base64url').slice(0, 32)}`,
}));

app.get('/health', (_request, response) => response.json({ status: 'ok', service: 'watome-api' }));
app.get('/ready', async (_request, response, next) => {
  try { const { prisma } = await import('./lib/prisma.js'); await prisma.$queryRaw`SELECT 1`; response.json({ status: 'ready' }); }
  catch (error) { next(error); }
});
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/me', meRouter);
app.use('/api/v1/invitations', invitationsRouter);
app.use('/api/v1/organisations', organisationsRouter);
app.use('/api/v1/projects', projectsRouter);
app.use('/api/v1/properties', propertiesRouter);
app.use('/api/v1/uploads', uploadsRouter);
app.use('/api/v1/listings', listingsRouter);
app.use('/api/v1/services', servicesRouter);
app.use(notFound);
app.use(errorHandler);
