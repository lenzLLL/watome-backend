import type { RequestHandler } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';
import { AppError } from '../errors.js';

const firebaseKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));

type FirebaseClaims = {
  sub: string;
  user_id?: string;
  email?: string;
  email_verified?: boolean;
  phone_number?: string;
  name?: string;
  picture?: string;
};

async function resolveFirebaseUser(claims: FirebaseClaims) {
  const firebaseUid = claims.user_id ?? claims.sub;
  const email = claims.email_verified === true && claims.email ? claims.email.toLowerCase() : null;
  const phone = claims.phone_number ?? null;
  if (!firebaseUid || (!email && !phone)) {
    throw new AppError(403, 'IDENTITY_NOT_VERIFIED', 'Firebase doit vérifier votre e-mail ou votre numéro de téléphone.');
  }

  const existing = await prisma.user.findUnique({ where: { firebaseUid } });
  const duplicate = await prisma.user.findFirst({
    where: {
      id: existing ? { not: existing.id } : undefined,
      OR: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])],
    },
    select: { id: true },
  });
  if (duplicate) throw new AppError(409, 'IDENTITY_ALREADY_LINKED', 'Cet e-mail ou numéro est déjà associé à un autre compte Watome.');

  const name = claims.name?.trim() || (email ? email.split('@')[0] : 'Membre') || 'Membre';
  if (existing) {
    return prisma.user.update({
      where: { id: existing.id },
      data: { ...(email ? { email } : {}), ...(phone ? { phone } : {}), ...(claims.picture ? { photoUrl: claims.picture } : {}) },
      select: { id: true, email: true, phone: true, name: true, photoUrl: true, createdAt: true },
    });
  }
  try {
    return await prisma.user.create({
      data: { firebaseUid, email, phone, name, photoUrl: claims.picture ?? null },
      select: { id: true, email: true, phone: true, name: true, photoUrl: true, createdAt: true },
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') {
      throw new AppError(409, 'IDENTITY_ALREADY_LINKED', 'Cet e-mail ou numéro est déjà associé à un autre compte Watome.');
    }
    throw error;
  }
}

export const requireAuth: RequestHandler = async (request, _response, next) => {
  try {
    const header = request.header('authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Connectez-vous avec Firebase pour continuer.');
    const { payload } = await jwtVerify(token, firebaseKeys, {
      algorithms: ['RS256'],
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID,
    });
    request.userId = (await resolveFirebaseUser(payload as unknown as FirebaseClaims)).id;
    next();
  } catch (error) {
    if (error instanceof AppError) next(error);
    else next(new AppError(401, 'INVALID_FIREBASE_TOKEN', 'Le jeton Firebase est invalide ou expiré.'));
  }
};