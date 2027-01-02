import type { ErrorRequestHandler, RequestHandler } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../errors.js';

export const notFound: RequestHandler = (_request, response) => {
  response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route introuvable.' } });
};

export const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  if (error instanceof ZodError) {
    response.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Vérifiez les informations saisies.', details: error.issues } });
    return;
  }
  if (error instanceof AppError) {
    response.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } });
    return;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      response.status(409).json({ error: { code: 'ALREADY_EXISTS', message: 'Cet élément existe déjà.' } });
      return;
    }
    if (error.code === 'P2025') {
      response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Élément introuvable.' } });
      return;
    }
    if (error.code === 'P2003') {
      response.status(400).json({ error: { code: 'INVALID_REFERENCE', message: 'Un élément lié est introuvable.' } });
      return;
    }
  }
  // Malformed JSON, body too large, CORS refusal: the client's request, not a server fault.
  const status = (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode?: number }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    response.status(status).json({ error: { code: 'BAD_REQUEST', message: 'Requête invalide.' } });
    return;
  }
  if ((error as Error).message === 'CORS origin denied') {
    response.status(403).json({ error: { code: 'ORIGIN_DENIED', message: 'Origine non autorisée.' } });
    return;
  }
  console.error('Unhandled API error', error);
  response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Une erreur est survenue.' } });
};
