import type { RequestHandler } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';
import { AppError } from '../errors.js';

const FIREBASE_KEYS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let firebaseKeys: JWTVerifyGetKey = createRemoteJWKSet(new URL(FIREBASE_KEYS_URL));

/** Tests sign their tokens with a local key. */
export function setFirebaseKeySet(keys: JWTVerifyGetKey) {
  firebaseKeys = keys;
}

type FirebaseClaims = {
  sub: string;
  email?: string;
  email_verified?: boolean;
  phone_number?: string;
  name?: string;
  picture?: string;
};

async function assertFree(userId: string | null, email: string | null, phone: string | null) {
  if (!email && !phone) return;
  const other = await prisma.user.findFirst({
    where: { ...(userId ? { id: { not: userId } } : {}), OR: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])] },
    select: { id: true },
  });
  if (other) throw new AppError(409, 'IDENTITY_ALREADY_LINKED', 'Cet e-mail ou ce numéro est déjà associé à un autre compte Watome.');
}

/** The Watome account of a Firebase identity: found, created on the first visit, updated only when something changed. */
async function resolveUser(claims: FirebaseClaims) {
  const firebaseUid = claims.sub;
  const email = claims.email_verified === true && claims.email ? claims.email.toLowerCase() : null;
  const phone = claims.phone_number ?? null;
  if (!firebaseUid || (!email && !phone)) {
    throw new AppError(403, 'IDENTITY_NOT_VERIFIED', 'Firebase doit vérifier votre e-mail ou votre numéro de téléphone.');
  }
  const existing = await prisma.user.findUnique({ where: { firebaseUid }, select: { id: true, email: true, phone: true, photoUrl: true } });
  if (existing) {
    const changes = {
      ...(email && email !== existing.email ? { email } : {}),
      ...(phone && phone !== existing.phone ? { phone } : {}),
      ...(claims.picture && !existing.photoUrl ? { photoUrl: claims.picture } : {}),
    };
    if (Object.keys(changes).length === 0) return existing.id;
    await assertFree(existing.id, changes.email ?? null, changes.phone ?? null);
    await prisma.user.update({ where: { id: existing.id }, data: changes });
    return existing.id;
  }
  await assertFree(null, email, phone);
  const name = claims.name?.trim() || 'Membre';
  try {
    const user = await prisma.user.create({ data: { firebaseUid, email, phone, name, photoUrl: claims.picture ?? null }, select: { id: true } });
    return user.id;
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') {
      // Two first requests at once: the other one created the account.
      const created = await prisma.user.findUnique({ where: { firebaseUid }, select: { id: true } });
      if (created) return created.id;
      throw new AppError(409, 'IDENTITY_ALREADY_LINKED', 'Cet e-mail ou ce numéro est déjà associé à un autre compte Watome.');
    }
    throw error;
  }
}

async function verify(token: string) {
  const { payload } = await jwtVerify(token, firebaseKeys, {
    algorithms: ['RS256'],
    issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
    audience: env.FIREBASE_PROJECT_ID,
  });
  return payload as unknown as FirebaseClaims;
}

function bearer(header: string | undefined) {
  return header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

export const requireAuth: RequestHandler = async (request, _response, next) => {
  try {
    const token = bearer(request.header('authorization'));
    if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Connectez-vous pour continuer.');
    let claims: FirebaseClaims;
    try {
      claims = await verify(token);
    } catch {
      throw new AppError(401, 'INVALID_FIREBASE_TOKEN', 'Votre session a expiré. Reconnectez-vous.');
    }
    request.userId = await resolveUser(claims);
    next();
  } catch (error) {
    next(error);
  }
};

/** Public routes that say more to a signed-in person (favourites, own listings). */
export const optionalAuth: RequestHandler = async (request, _response, next) => {
  const token = bearer(request.header('authorization'));
  if (!token) return next();
  try {
    request.userId = await resolveUser(await verify(token));
  } catch {
    // An expired token on a public page is not an error: the page shows the public view.
  }
  next();
};
