import { beforeEach, describe, expect, it } from 'vitest';
import { client, person, resetDb, unread } from './helpers.js';

beforeEach(resetDb);

async function craftsman(name: string, phone: string) {
  const p = await person(name, phone);
  const profile = await p.put('/api/v1/services/artisan-profile', { businessName: name, trades: ['Plomberie'], city: 'Yaoundé', phone, prices: [{ label: 'Déplacement', amount: 5000 }] }).expect(200);
  return { ...p, artisanId: profile.body.data.id as string };
}

describe('services', () => {
  it('lists the 26 trades of the app', async () => {
    const trades = (await client().get('/api/v1/services/trades').expect(200)).body.data;
    expect(trades).toHaveLength(26);
    expect(trades[0]).toMatchObject({ name: 'Plomberie', family: 'Réparations à la maison' });
  });

  it('request, quotes, escrow, confirmation and review', async () => {
    const client1 = await person('Awa Njoya', '+237670000030');
    const ngono = await craftsman('Plomberie Ngono', '+237670000040');
    const kamga = await craftsman('Thierry Kamga', '+237670000041');
    expect((await ngono.get('/api/v1/me').expect(200)).body.data.profiles).toContain('ARTISAN');
    const asked = await client1.post('/api/v1/services/requests', { trade: 'Plomberie', description: 'Fuite sous l’évier de la cuisine', placeLabel: 'Bastos', city: 'Yaoundé', when: 'URGENT' }).expect(201);
    const requestId = asked.body.data.id;
    expect((await unread(ngono)).map((n) => n.title)).toContain('Urgent : Plomberie');
    expect((await ngono.get('/api/v1/services/inbox').expect(200)).body.data.requests).toHaveLength(1);
    const q1 = await ngono.post(`/api/v1/services/requests/${requestId}/quotes`, { price: 15_000, note: 'Siphon compris' }).expect(201);
    await kamga.post(`/api/v1/services/requests/${requestId}/quotes`, { price: 12_000 }).expect(201);
    await kamga.post(`/api/v1/services/requests/${requestId}/quotes`, { price: 11_000 }).expect(409);
    const seenByKamga = (await kamga.get(`/api/v1/services/requests/${requestId}`).expect(200)).body.data;
    expect(seenByKamga.quotes).toHaveLength(1);
    const mine = (await client1.get('/api/v1/services/requests/mine').expect(200)).body.data[0];
    expect(mine.quotes.map((q: { price: number }) => q.price)).toEqual([12_000, 15_000]);
    const job = await client1.post(`/api/v1/services/quotes/${q1.body.data.id}/accept`).expect(201);
    expect(job.body.data).toMatchObject({ status: 'ESCROWED', amount: 15_000 });
    expect((await unread(kamga)).map((n) => n.kind)).toContain('QUOTE_DECLINED');
    const jobUrl = `/api/v1/services/jobs/${job.body.data.id}`;
    await client1.post(`${jobUrl}/status`, { status: 'DONE' }).expect(403);
    await ngono.post(`${jobUrl}/confirm`).expect(403);
    await client1.post(`${jobUrl}/confirm`).expect(409);
    await ngono.post(`${jobUrl}/status`, { status: 'EN_ROUTE' }).expect(200);
    await ngono.post(`${jobUrl}/status`, { status: 'IN_PROGRESS' }).expect(200);
    await ngono.post(`${jobUrl}/status`, { status: 'EN_ROUTE' }).expect(409);
    await ngono.post(`${jobUrl}/status`, { status: 'DONE' }).expect(200);
    const detail = (await client1.get(jobUrl).expect(200)).body.data;
    expect(detail.artisan.phone).toBe('+237670000040');
    await client1.post(`${jobUrl}/confirm`).expect(200);
    expect((await unread(ngono)).map((n) => n.kind)).toContain('JOB_RELEASED');
    await client1.post(`${jobUrl}/review`, { stars: 4, tags: ['Ponctuel'] }).expect(201);
    await client1.post(`${jobUrl}/review`, { stars: 5 }).expect(409);
    const profile = (await client().get(`/api/v1/services/artisans/${ngono.artisanId}`).expect(200)).body.data;
    expect(profile).toMatchObject({ rating: 4, reviewsCount: 1, jobsCount: 1 });
    expect(profile.phone).toBeUndefined();
    const earnings = (await ngono.get('/api/v1/services/earnings').expect(200)).body.data;
    expect(earnings.released).toMatchObject({ amount: 15_000, jobs: 1 });
  });

  it('a disputed job can be refunded by the craftsman', async () => {
    const buyer = await person('Awa Njoya', '+237670000030');
    const ngono = await craftsman('Plomberie Ngono', '+237670000040');
    const asked = await buyer.post('/api/v1/services/requests', { trade: 'Plomberie', description: 'Chasse d’eau cassée', placeLabel: 'Bastos' }).expect(201);
    const quote = await ngono.post(`/api/v1/services/requests/${asked.body.data.id}/quotes`, { price: 8000 }).expect(201);
    const job = await buyer.post(`/api/v1/services/quotes/${quote.body.data.id}/accept`).expect(201);
    const jobUrl = `/api/v1/services/jobs/${job.body.data.id}`;
    await buyer.post(`${jobUrl}/dispute`, { note: 'Il n’est jamais venu' }).expect(200);
    await ngono.post(`${jobUrl}/refund`).expect(200);
    expect((await unread(buyer)).map((n) => n.kind)).toContain('JOB_REFUNDED');
    await buyer.post(`/api/v1/services/requests/${asked.body.data.id}/cancel`).expect(409);
  });

  it('a craftsman does not see requests of other trades', async () => {
    const buyer = await person('Awa Njoya', '+237670000030');
    const ngono = await craftsman('Plomberie Ngono', '+237670000040');
    const asked = await buyer.post('/api/v1/services/requests', { trade: 'Peinture', description: 'Repeindre le salon', placeLabel: 'Bastos' }).expect(201);
    await ngono.get(`/api/v1/services/requests/${asked.body.data.id}`).expect(404);
    await ngono.post(`/api/v1/services/requests/${asked.body.data.id}/quotes`, { price: 1000 }).expect(404);
    await buyer.post('/api/v1/services/requests', { trade: 'Astrologie', description: 'Lire les étoiles', placeLabel: 'Bastos' }).expect(400);
  });
});
