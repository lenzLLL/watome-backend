import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { env } from './config/env.js';
import { authRouter } from './modules/auth/router.js';
import { projectsRouter } from './modules/projects/router.js';
import { uploadsRouter } from './modules/uploads/router.js';
import { listingUploadsRouter } from './modules/uploads/listing-router.js';
import { listingsRouter } from './modules/listings/router.js';
import { errorHandler, notFound } from './common/middleware/errors.js';
import type { RequestHandler } from 'express';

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
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false }));
app.get('/health', (_request, response) => response.json({ status: 'ok', service: 'watome-api' }));
app.get('/ready', async (_request, response, next) => {
  try { const { prisma } = await import('./lib/prisma.js'); await prisma.$queryRaw`SELECT 1`; response.json({ status: 'ready' }); }
  catch (error) { next(error); }
});
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/projects', projectsRouter);
app.use('/api/v1/uploads', uploadsRouter);
app.use('/api/v1/uploads/listings', listingUploadsRouter);
app.use('/api/v1/listings', listingsRouter);
app.use(notFound);
app.use(errorHandler);


