import { beforeEach, describe, expect, it } from 'vitest';
import { client, person, resetDb, site, tokenFor } from './helpers.js';

beforeEach(resetDb);

describe('the signed-in person', () => {
  it('needs a valid Firebase session', async () => {
    expect((await client().get('/api/v1/me').expect(401)).body.error.message).toBe('Connectez-vous pour continuer.');
    await client('not-a-token').get('/api/v1/me').expect(401);
    const unverified = await tokenFor('uid-x', { email: 'x@example.com', email_verified: false });
    await client(unverified).get('/api/v1/me').expect(403);
  });

  it('keeps the profiles chosen at sign-up', async () => {
    const p = await person('Awa Njoya', '+237670000030');
    const updated = await p.patch('/api/v1/me', { name: 'Awa N.', city: 'Douala', profiles: ['SEEKER', 'TENANT', 'SEEKER'] }).expect(200);
    expect(updated.body.data).toMatchObject({ name: 'Awa N.', city: 'Douala', profiles: ['SEEKER', 'TENANT'] });
    await p.patch('/api/v1/me', { profiles: ['ASTRONAUT'] }).expect(400);
  });

  it('lists every space and counts unread notifications', async () => {
    const { owner, url, add } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    const spaces = (await chief.get('/api/v1/me/spaces').expect(200)).body.data;
    expect(spaces.projects[0]).toMatchObject({ name: 'Villa Bonamoussadi', role: 'SITE_MANAGER', progress: 0 });
    expect((await chief.get('/api/v1/me/notifications/count').expect(200)).body.data.unread).toBe(1);
    await chief.post('/api/v1/me/notifications/read').expect(200);
    expect((await chief.get('/api/v1/me/notifications/count')).body.data.unread).toBe(0);
  });

  it('deletes the account but keeps what was written on shared sites', async () => {
    const { url, add, owner } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    await chief.post(`${url}/expenses`, { title: 'Sable', amount: 20_000 }).expect(201);
    await chief.delete('/api/v1/me').expect(204);
    const expenses = (await owner.get(`${url}/expenses`).expect(200)).body.data;
    expect(expenses[0].creator.name).toBe('Compte supprimé');
    const members = (await owner.get(`${url}/members`).expect(200)).body.data;
    expect(members).toHaveLength(1);
  });
});
