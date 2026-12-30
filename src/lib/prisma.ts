import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as { watomePrisma?: PrismaClient };
export const prisma = globalForPrisma.watomePrisma ?? new PrismaClient();
if (process.env.NODE_ENV !== 'production') globalForPrisma.watomePrisma = prisma;
