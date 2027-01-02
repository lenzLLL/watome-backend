import type { ServiceWhen } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { notify } from '../notifications/service.js';

/** The 26 services of the app, by family (the names are the app's). */
export const TRADES = [
  { name: 'Plomberie', people: 'Plombiers', family: 'Réparations à la maison' },
  { name: 'Électricité', people: 'Électriciens', family: 'Réparations à la maison' },
  { name: 'Serrurerie', people: 'Serruriers', family: 'Réparations à la maison' },
  { name: 'Vitrerie', people: 'Vitriers', family: 'Réparations à la maison' },
  { name: 'Électroménager', people: 'Réparateurs', family: 'Réparations à la maison' },
  { name: 'Clim', people: 'Frigoristes', family: 'Réparations à la maison' },
  { name: 'Maçonnerie', people: 'Maçons', family: 'Travaux' },
  { name: 'Peinture', people: 'Peintres', family: 'Travaux' },
  { name: 'Menuiserie', people: 'Menuisiers', family: 'Travaux' },
  { name: 'Carrelage', people: 'Carreleurs', family: 'Travaux' },
  { name: 'Soudure', people: 'Soudeurs', family: 'Travaux' },
  { name: 'Toiture et étanchéité', people: 'Couvreurs', family: 'Travaux' },
  { name: 'Plâtre et faux plafond', people: 'Plâtriers', family: 'Travaux' },
  { name: 'Nettoyage', people: 'Agents de nettoyage', family: 'Entretien' },
  { name: 'Jardinage', people: 'Jardiniers', family: 'Entretien' },
  { name: 'Vidange de fosse', people: 'Vidangeurs', family: 'Entretien' },
  { name: 'Désinsectisation', people: 'Désinsectiseurs', family: 'Entretien' },
  { name: 'Gardiennage', people: 'Agences de gardiennage', family: 'Sécurité' },
  { name: 'Caméras et alarmes', people: 'Installateurs', family: 'Sécurité' },
  { name: "Location d'engins", people: "Loueurs d'engins", family: 'Chantier et études' },
  { name: 'Transport de matériaux', people: 'Transporteurs', family: 'Chantier et études' },
  { name: 'Géomètre', people: 'Géomètres', family: 'Chantier et études' },
  { name: "Bureau d'études", people: "Bureaux d'études", family: 'Chantier et études' },
  { name: "Laboratoire d'essais", people: 'Laboratoires', family: 'Chantier et études' },
  { name: 'Forage', people: 'Foreurs', family: 'Chantier et études' },
  { name: 'Déménagement', people: 'Déménageurs', family: 'Vie pratique' },
] as const;

export const TRADE_NAMES = TRADES.map((t) => t.name) as [string, ...string[]];

export type NewServiceRequest = {
  trade: string;
  description: string;
  placeLabel: string;
  photoKeys?: string[];
  city?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  when?: ServiceWhen;
  wantedAt?: Date | null;
  propertyId?: string | null;
  unitId?: string | null;
  projectId?: string | null;
};

/** A request for a service; the available craftsmen of the trade (in the city, when known) are told. */
export async function openServiceRequest(clientId: string, input: NewServiceRequest) {
  const request = await prisma.serviceRequest.create({ data: { clientId, ...input, photoKeys: input.photoKeys ?? [] } });
  const artisans = await prisma.artisanProfile.findMany({
    where: { trades: { has: input.trade }, available: true, userId: { not: clientId }, ...(input.city ? { city: { equals: input.city, mode: 'insensitive' } } : {}) },
    select: { userId: true },
    orderBy: [{ verified: 'desc' }, { rating: 'desc' }],
    take: 50,
  });
  await notify(artisans.map((a) => a.userId), { kind: 'SERVICE_REQUEST', title: request.when === 'URGENT' ? `Urgent : ${input.trade}` : `Demande : ${input.trade}`, body: `${input.placeLabel} : ${input.description.slice(0, 120)}`, entity: 'ServiceRequest', entityId: request.id }, clientId);
  return request;
}
