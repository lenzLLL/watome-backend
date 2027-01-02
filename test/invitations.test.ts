import { beforeEach, describe, expect, it } from 'vitest';
import { client, person, resetDb, site, unread } from './helpers.js';

beforeEach(resetDb);

describe('invitations', () => {
  it('a code shows what it opens before sign-in, then gives the role once', async () => {
    const { owner, url, id } = await site();
    const sent = await owner.post(`${url}/invitations`, { role: 'SITE_MANAGER', phone: '+237670000002' }).expect(201);
    const code: string = sent.body.data.code;
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    const preview = (await client().get(`/api/v1/invitations/${code.toLowerCase()}`).expect(200)).body.data;
    expect(preview).toMatchObject({ kind: 'PROJECT', role: 'SITE_MANAGER', state: 'PENDING', project: { name: 'Villa Bonamoussadi' }, invitedBy: { name: 'Paul Mbarga' } });
    const chief = await person('Jean Chef', '+237670000002');
    expect((await chief.get('/api/v1/me/invitations')).body.data).toHaveLength(1);
    const accepted = await chief.post(`/api/v1/invitations/${code}/accept`).expect(200);
    expect(accepted.body.data.opened).toEqual({ kind: 'PROJECT', id });
    expect((await chief.get(url).expect(200)).body.data.role).toBe('SITE_MANAGER');
    expect((await unread(owner)).map((n) => n.kind)).toContain('INVITATION_ACCEPTED');
    const other = await person('Autre', '+237670000008');
    expect((await other.post(`/api/v1/invitations/${code}/accept`).expect(410)).body.error.code).toBe('INVITATION_ACCEPTED');
  });

  it('a revoked code opens nothing', async () => {
    const { owner, url } = await site();
    const sent = await owner.post(`${url}/invitations`, { role: 'GUEST' }).expect(201);
    await owner.delete(`${url}/invitations/${sent.body.data.id}`).expect(204);
    const guest = await person('Marie', '+237670000004');
    await guest.post(`/api/v1/invitations/${sent.body.data.code}/accept`).expect(410);
    await guest.get(url).expect(404);
  });

  it('only those who run the site invite, and a manager cannot invite an administrator', async () => {
    const { owner, url, add } = await site();
    const manager = await add('Chef projet', '+237670000010', 'PROJECT_MANAGER');
    const worker = await add('Samuel', '+237670000006', 'WORKER');
    await worker.post(`${url}/invitations`, { role: 'GUEST' }).expect(403);
    await manager.post(`${url}/invitations`, { role: 'ADMIN' }).expect(403);
    await manager.post(`${url}/invitations`, { role: 'WORKER' }).expect(201);
    await owner.post(`${url}/invitations`, { role: 'OWNER' }).expect(400);
  });

  it('brings people into a company, whose sites its administrators follow', async () => {
    const boss = await person('Directrice', '+237670000020');
    const org = await boss.post('/api/v1/organisations', { name: 'BTP Kamga', city: 'Douala' }).expect(201);
    const accountant = await person('Comptable', '+237670000021');
    const invite = await boss.post(`/api/v1/organisations/${org.body.data.id}/invitations`, { role: 'ACCOUNTANT' }).expect(201);
    await accountant.post(`/api/v1/invitations/${invite.body.data.code}/accept`).expect(200);
    const project = await boss.post('/api/v1/projects', { name: 'Immeuble Akwa', organisationId: org.body.data.id, budget: 90_000_000 }).expect(201);
    expect(project.body.data.role).toBe('ADMIN');
    expect((await accountant.get(`/api/v1/projects/${project.body.data.id}`).expect(200)).body.data.role).toBe('ACCOUNTANT');
    const detail = (await accountant.get(`/api/v1/organisations/${org.body.data.id}`).expect(200)).body.data;
    expect(detail.projects[0]).toMatchObject({ name: 'Immeuble Akwa', budget: 90_000_000 });
    await boss.patch(`/api/v1/organisations/${org.body.data.id}/members/${boss.id}`, { role: 'MEMBER' }).expect(409);
    const stranger = await person('Inconnu', '+237670000099');
    await stranger.post('/api/v1/projects', { name: 'Faux', organisationId: org.body.data.id }).expect(403);
  });
});
