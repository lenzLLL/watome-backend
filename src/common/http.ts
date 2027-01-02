import type { Request } from 'express';
import { z } from 'zod';
import { AppError } from './errors.js';

/** A route parameter, as text. */
export function param(request: Request, name: string) {
  return String(request.params[name] ?? '');
}

export function userId(request: Request) {
  if (!request.userId) throw new AppError(401, 'UNAUTHENTICATED', 'Connectez-vous pour continuer.');
  return request.userId;
}

export const text = (min: number, max: number) => z.string().trim().min(min).max(max);
export const optionalText = (max: number) => z.string().trim().max(max).optional();
export const amount = z.number().int().positive().max(2_000_000_000);
export const amountOrZero = z.number().int().nonnegative().max(2_000_000_000);
export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date au format AAAA-MM-JJ.');
export const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mois au format AAAA-MM.');
export const storageKey = z.string().trim().min(1).max(500);

/** `take` and `cursor` of a growing list (newest first). */
export function page(request: Request, max = 50) {
  const take = Math.min(Math.max(Number(request.query.take ?? max) || max, 1), 100);
  const cursor = typeof request.query.cursor === 'string' && request.query.cursor ? request.query.cursor : undefined;
  return { take, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) };
}

/** A day (AAAA-MM-JJ) as a UTC midnight date, the way `@db.Date` columns store it. */
export function dateOfDay(value: string) {
  return new Date(`${value}T00:00:00.000Z`);
}

/** A date (AAAA-MM-JJ, midnight UTC) or a moment (ISO 8601). */
export const date = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/, 'Date invalide.')
  .transform((value, context) => {
    const parsed = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value);
    if (Number.isNaN(parsed.getTime())) {
      context.addIssue({ code: 'custom', message: 'Date invalide.' });
      return z.NEVER;
    }
    return parsed;
  });

/** A phone number in international form, as Firebase gives it: +237677123456. */
export const phone = z.string().trim().transform((v) => v.replace(/[\s.-]/g, '')).pipe(z.string().regex(/^\+\d{8,15}$/, 'Numéro au format international, par exemple +237677123456.'));
export const email = z.email('Adresse e-mail invalide.').transform((v) => v.trim().toLowerCase());

export const projectPrefix = (projectId: string) => `watome/projects/${projectId}/`;
export const userPrefix = (userId: string) => `watome/users/${userId}/`;

/** A file sent before through a signed link, in one of these folders. */
export const keyIn = (...prefixes: string[]) => storageKey.refine((key) => !key.includes('..') && prefixes.some((prefix) => key.startsWith(prefix)), 'Ce fichier ne vous appartient pas.');

/** The cursor of the next page, when this one is full. */
export function nextCursor<T extends { id: string }>(rows: T[], take: number) {
  return rows.length === take ? (rows[rows.length - 1]?.id ?? null) : null;
}

/** A query flag: ?x=1 or ?x=true. */
export function flag(request: Request, name: string) {
  const value = request.query[name];
  return value === '1' || value === 'true';
}

/** A month (AAAA-MM) as its first day and the first day of the next month, in UTC. */
export function monthRange(value: string) {
  const [year, month] = value.split('-').map(Number) as [number, number];
  return { from: new Date(Date.UTC(year, month - 1, 1)), to: new Date(Date.UTC(year, month, 1)) };
}

/** This month, AAAA-MM. */
export function currentPeriod(now = new Date()) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}
