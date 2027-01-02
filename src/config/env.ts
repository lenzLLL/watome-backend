import 'dotenv/config';
import { z } from 'zod';

const result = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  FIREBASE_PROJECT_ID: z.string().trim().min(1, 'FIREBASE_PROJECT_ID is required'),
  APP_ORIGIN: z.string().default('http://localhost:3000,http://localhost:5173'),
  S3_BUCKET: z.string().trim().min(1).optional(),
  S3_REGION: z.string().trim().default('eu-north-1'),
  S3_ENDPOINT: z.string().url().optional(),
}).safeParse(process.env);

if (!result.success) {
  console.error('Invalid backend environment configuration.', result.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...result.data,
  appOrigins: result.data.APP_ORIGIN.split(',').map((value) => value.trim()).filter(Boolean),
};
