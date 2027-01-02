import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../common/async-handler.js';
import { AppError } from '../../common/errors.js';
import { date, keyIn, latitude, longitude, optionalText, param, projectPrefix, text } from '../../common/http.js';
import { audit } from '../../common/audit.js';
import { mediaUrl } from '../../lib/storage.js';
import { FIELD_ROLES, FOLLOWERS, MANAGERS, requireRole } from './access.js';

/** The building level by level, its rooms, the networks before the walls close, and the land. */
export const buildingRouter = Router({ mergeParams: true });

const networkKind = z.enum(['ELECTRICITY', 'WATER', 'DRAINAGE']);

buildingRouter.get('/levels', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const [levels, counts] = await Promise.all([
    prisma.buildingLevel.findMany({ where: { projectId: m.projectId }, include: { rooms: { orderBy: { position: 'asc' } } }, orderBy: { position: 'asc' } }),
    prisma.networkPhoto.groupBy({ by: ['roomId', 'kind'], where: { projectId: m.projectId }, _count: true }),
  ]);
  const photosOf = (roomId: string) => Object.fromEntries(networkKind.options.map((k) => [k, counts.find((c) => c.roomId === roomId && c.kind === k)?._count ?? 0]));
  response.json({ data: levels.map((l) => ({ ...l, rooms: l.rooms.map((r) => ({ ...r, networkPhotos: photosOf(r.id) })) })) });
}));

buildingRouter.post('/levels', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ code: text(1, 12), name: text(2, 80), note: optionalText(500), rooms: z.array(text(1, 80)).max(60).default([]) }).parse(request.body);
  const last = await prisma.buildingLevel.findFirst({ where: { projectId: m.projectId }, orderBy: { position: 'desc' }, select: { position: true } });
  const level = await prisma.buildingLevel.create({
    data: { projectId: m.projectId, code: input.code, name: input.name, note: input.note ?? null, position: (last?.position ?? 0) + 1, rooms: { create: [...new Set(input.rooms)].map((name, i) => ({ name, position: i + 1 })) } },
    include: { rooms: { orderBy: { position: 'asc' } } },
  });
  await audit(m.projectId, m.userId, 'LEVEL_ADDED', 'BuildingLevel', level.id, { code: level.code });
  response.status(201).json({ data: level });
}));

async function levelOf(projectId: string, levelId: string) {
  const level = await prisma.buildingLevel.findFirst({ where: { id: levelId, projectId } });
  if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'Niveau introuvable.');
  return level;
}

buildingRouter.patch('/levels/:levelId', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ name: text(2, 80), note: optionalText(500), progress: z.number().int().min(0).max(100) }).partial().parse(request.body);
  const level = await levelOf(m.projectId, param(request, 'levelId'));
  response.json({ data: await prisma.buildingLevel.update({ where: { id: level.id }, data: input, include: { rooms: { orderBy: { position: 'asc' } } } }) });
}));

buildingRouter.post('/levels/:levelId/rooms', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ name: text(1, 80), note: optionalText(500) }).parse(request.body);
  const level = await levelOf(m.projectId, param(request, 'levelId'));
  const last = await prisma.room.findFirst({ where: { levelId: level.id }, orderBy: { position: 'desc' }, select: { position: true } });
  response.status(201).json({ data: await prisma.room.create({ data: { levelId: level.id, name: input.name, note: input.note ?? null, position: (last?.position ?? 0) + 1 } }) });
}));

async function roomOf(projectId: string, roomId: string) {
  const room = await prisma.room.findFirst({ where: { id: roomId, level: { projectId } } });
  if (!room) throw new AppError(404, 'ROOM_NOT_FOUND', 'Pièce introuvable.');
  return room;
}

buildingRouter.patch('/rooms/:roomId', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const input = z.object({ name: text(1, 80), alert: z.boolean(), note: optionalText(500) }).partial().parse(request.body);
  const room = await roomOf(m.projectId, param(request, 'roomId'));
  response.json({ data: await prisma.room.update({ where: { id: room.id }, data: input }) });
}));

// Networks: photos of pipes and cables before the walls are closed ---------

buildingRouter.get('/network-photos', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const kind = networkKind.optional().parse(request.query.kind || undefined);
  const roomId = typeof request.query.roomId === 'string' && request.query.roomId ? request.query.roomId : undefined;
  const photos = await prisma.networkPhoto.findMany({
    where: { projectId: m.projectId, ...(kind ? { kind } : {}), ...(roomId ? { roomId } : {}) },
    include: { author: { select: { id: true, name: true } }, room: { select: { id: true, name: true, level: { select: { code: true, name: true } } } } },
    orderBy: { takenAt: 'desc' },
    take: 300,
  });
  response.json({ data: await Promise.all(photos.map(async (p) => ({ ...p, url: await mediaUrl(p.key) }))) });
}));

buildingRouter.post('/network-photos', asyncHandler(async (request, response) => {
  const m = requireRole(request, [...FIELD_ROLES, 'WORKER']);
  const input = z.object({ roomId: z.string().min(1), kind: networkKind, key: keyIn(projectPrefix(m.projectId)), note: optionalText(500), latitude: latitude.optional(), longitude: longitude.optional(), takenAt: date.optional() }).parse(request.body);
  await roomOf(m.projectId, input.roomId);
  const photo = await prisma.networkPhoto.create({ data: { projectId: m.projectId, authorId: m.userId, ...input } });
  await audit(m.projectId, m.userId, 'NETWORK_PHOTO_ADDED', 'NetworkPhoto', photo.id, { kind: photo.kind });
  response.status(201).json({ data: { ...photo, url: await mediaUrl(photo.key) } });
}));

// The land: title deed and boundary markers --------------------------------

buildingRouter.get('/land', asyncHandler(async (request, response) => {
  const m = requireRole(request, FOLLOWERS);
  const [land, markers] = await Promise.all([
    prisma.landInfo.findUnique({ where: { projectId: m.projectId } }),
    prisma.boundaryMarker.findMany({ where: { projectId: m.projectId }, orderBy: { label: 'asc' } }),
  ]);
  response.json({ data: { land, markers } });
}));

buildingRouter.put('/land', asyncHandler(async (request, response) => {
  const m = requireRole(request, [...MANAGERS, 'EXPERT']);
  const input = z.object({ titleNumber: optionalText(80), titleVerified: z.boolean().optional(), areaM2: z.number().int().positive().max(100_000_000).optional(), surveyor: optionalText(120), surveyedAt: date.optional(), note: optionalText(1000) }).parse(request.body);
  const land = await prisma.landInfo.upsert({ where: { projectId: m.projectId }, create: { projectId: m.projectId, ...input }, update: input });
  await audit(m.projectId, m.userId, 'LAND_UPDATED', 'LandInfo', m.projectId, { fields: Object.keys(input) });
  response.json({ data: land });
}));

buildingRouter.put('/land/markers/:label', asyncHandler(async (request, response) => {
  const m = requireRole(request, FIELD_ROLES);
  const label = text(1, 20).parse(param(request, 'label'));
  const input = z.object({ latitude, longitude }).parse(request.body);
  const data = { ...input, recordedAt: new Date(), recordedById: m.userId };
  const marker = await prisma.boundaryMarker.upsert({ where: { projectId_label: { projectId: m.projectId, label } }, create: { projectId: m.projectId, label, ...data }, update: data });
  await audit(m.projectId, m.userId, 'MARKER_RECORDED', 'BoundaryMarker', marker.id, { label });
  response.json({ data: marker });
}));

buildingRouter.delete('/land/markers/:label', asyncHandler(async (request, response) => {
  const m = requireRole(request, [...MANAGERS, 'EXPERT']);
  await prisma.boundaryMarker.deleteMany({ where: { projectId: m.projectId, label: param(request, 'label') } });
  response.status(204).end();
}));
