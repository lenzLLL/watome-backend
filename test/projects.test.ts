import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { person, resetDb, site, unread } from './helpers.js';

beforeEach(resetDb);

describe('sites', () => {
  it('a new site starts at 0 % with the usual stages, in proper French', async () => {
    const { owner, url } = await site();
    const stages = (await owner.get(`${url}/stages`).expect(200)).body.data;
    expect(stages).toHaveLength(12);
    expect(stages.every((s: { progress: number; status: string }) => s.progress === 0 && s.status === 'UPCOMING')).toBe(true);
    expect(stages.map((s: { name: string }) => s.name)).toContain('Élévation des murs');
    const dashboard = (await owner.get(`${url}/dashboard`).expect(200)).body.data;
    expect(dashboard.progress).toBe(0);
    expect(dashboard.currentStage.name).toBe('Implantation et terrassement');
  });

  it('keeps the stages the owner chose', async () => {
    const owner = await person('Paul Mbarga', '+237670000001');
    const created = await owner.post('/api/v1/projects', { name: 'Boutique', stages: ['Fondations', 'Murs', 'Toit'] }).expect(201);
    const stages = (await owner.get(`/api/v1/projects/${created.body.data.id}/stages`).expect(200)).body.data;
    expect(stages.map((s: { name: string }) => s.name)).toEqual(['Fondations', 'Murs', 'Toit']);
  });

  it('a partial update keeps the budget', async () => {
    const { owner, url } = await site(30_000_000);
    await owner.patch(url, { name: 'Villa B' }).expect(200);
    const project = (await owner.get(url).expect(200)).body.data;
    expect(project.name).toBe('Villa B');
    expect(project.budget).toBe(30_000_000);
  });

  it('a stranger does not even learn the site exists', async () => {
    const { url } = await site();
    const stranger = await person('Inconnu', '+237670000099');
    const res = await stranger.get(url).expect(404);
    expect(res.body.error.message).toBe('Chantier introuvable.');
  });

  it('hides the money from the expert and from a guest without finance access', async () => {
    const { url, add } = await site();
    const expert = await add('Alice Expert', '+237670000003', 'EXPERT');
    const guest = await add('Marie Famille', '+237670000004', 'GUEST');
    const bank = await add('Banque', '+237670000005', 'GUEST', true);
    const seen = (await expert.get(`${url}/dashboard`).expect(200)).body.data;
    expect(seen.money).toBeUndefined();
    expect(seen.project.budget).toBeNull();
    expect(seen.permissions.seeMoney).toBe(false);
    await expert.get(`${url}/expenses`).expect(403);
    await expert.get(`${url}/orders`).expect(403);
    await guest.get(`${url}/transfers`).expect(403);
    expect((await guest.get(`${url}/dashboard`).expect(200)).body.data.money).toBeUndefined();
    const banked = (await bank.get(`${url}/dashboard`).expect(200)).body.data;
    expect(banked.money.budget).toBe(30_000_000);
  });

  it('with an expert, a finished stage waits for the expert to validate it', async () => {
    const { owner, url, add } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    const expert = await add('Alice Expert', '+237670000003', 'EXPERT');
    const [stage] = (await owner.get(`${url}/stages`)).body.data;
    const done = await chief.patch(`${url}/stages/${stage.id}/progress`, { progress: 100 }).expect(200);
    expect(done.body.data.status).toBe('REVIEW');
    expect((await unread(expert)).map((n) => n.kind)).toContain('STAGE_TO_REVIEW');
    await owner.patch(`${url}/stages/${stage.id}/review`, { decision: 'APPROVED' }).expect(403);
    await expert.patch(`${url}/stages/${stage.id}/review`, { decision: 'CHANGES_REQUESTED' }).expect(400);
    const back = await expert.patch(`${url}/stages/${stage.id}/review`, { decision: 'CHANGES_REQUESTED', note: 'Reprendre le ferraillage' }).expect(200);
    expect(back.body.data).toMatchObject({ status: 'IN_PROGRESS', progress: 90 });
    await chief.patch(`${url}/stages/${stage.id}/progress`, { progress: 100 }).expect(200);
    const approved = await expert.patch(`${url}/stages/${stage.id}/review`, { decision: 'APPROVED' }).expect(200);
    expect(approved.body.data.status).toBe('DONE');
  });

  it('without an expert, a finished stage is done at once', async () => {
    const { owner, url } = await site();
    const [stage] = (await owner.get(`${url}/stages`)).body.data;
    const done = await owner.patch(`${url}/stages/${stage.id}/progress`, { progress: 100 }).expect(200);
    expect(done.body.data.status).toBe('DONE');
  });

  it('adds members by phone and never touches the owner', async () => {
    const { owner, url, id } = await site();
    const chief = await person('Jean Chef', '+237670000002');
    await owner.post(`${url}/members`, { phone: '+237 670 000 002', role: 'SITE_MANAGER' }).expect(201);
    await owner.post(`${url}/members`, { phone: '+237670000077', role: 'WORKER' }).expect(404);
    await owner.patch(`${url}/members/${owner.id}`, { role: 'GUEST' }).expect(403);
    const list = (await chief.get(`${url}/members`).expect(200)).body.data;
    expect(list.map((m: { role: string }) => m.role).sort()).toEqual(['OWNER', 'SITE_MANAGER']);
    expect((await unread(chief))[0]).toMatchObject({ kind: 'MEMBER_ADDED' });
    expect((await chief.get('/api/v1/projects').expect(200)).body.data[0].id).toBe(id);
  });

  it('rejects bad input with a readable message', async () => {
    const owner = await person('Paul Mbarga', '+237670000001');
    const res = await owner.post('/api/v1/projects', { name: 'x', budget: -5 }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const broken = await request(app).post('/api/v1/projects').set('Content-Type', 'application/json').send('{"name":').expect(400);
    expect(broken.body.error.code).toBe('BAD_REQUEST');
  });
});
