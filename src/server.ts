import { app } from './app.js';
import { env } from './config/env.js';
import { prisma } from './lib/prisma.js';

async function main() {
  await prisma.$connect();
  const server = app.listen(env.PORT, () => console.info(`Watome API listening on port ${env.PORT}`));
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info(`Received ${signal}; shutting down Watome API.`);
    server.close(() => { void prisma.$disconnect().finally(() => process.exit(0)); });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(async (error: unknown) => { console.error('Unable to start Watome API.', error); await prisma.$disconnect(); process.exit(1); });
