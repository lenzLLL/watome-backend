import { beforeEach, describe, expect, it } from 'vitest';
import { client, person, resetDb, unread, userFile } from './helpers.js';

beforeEach(resetDb);

const house = { title: 'Villa 4 chambres à Bastos', description: 'Belle villa avec jardin et parking', location: 'Bastos, Yaoundé', city: 'Yaoundé', price: 85_000_000, sale: true, kind: 0, bedrooms: 4 };

describe('listings', () => {
  it('a listing with photos and no video is public, filtered, and out of the video feed', async () => {
    const seller = await person('Vendeur', '+237670000060');
    await seller.post('/api/v1/listings', house).expect(400);
    await seller.post('/api/v1/listings', { ...house, photoKeys: ['watome/users/someone-else/media/x.jpg'] }).expect(400);
    const created = await seller.post('/api/v1/listings', { ...house, photoKeys: [userFile(seller.id, 'facade.jpg')] }).expect(201);
    expect(created.body.data).toMatchObject({ hasVideo: false, videoUrl: null, mine: true, status: 'ONLINE' });
    expect(created.body.data.coverUrl).toContain('facade.jpg');
    const visitor = client();
    expect((await visitor.get('/api/v1/listings').expect(200)).body.data).toHaveLength(1);
    expect((await visitor.get('/api/v1/listings?sale=0').expect(200)).body.data).toHaveLength(0);
    expect((await visitor.get('/api/v1/listings?maxPrice=50000000').expect(200)).body.data).toHaveLength(0);
    expect((await visitor.get('/api/v1/listings?city=yaoundé&bedrooms=3&q=jardin').expect(200)).body.data).toHaveLength(1);
    expect((await visitor.get('/api/v1/listings/feed').expect(200)).body.data).toHaveLength(0);
    const detail = (await visitor.get(`/api/v1/listings/${created.body.data.id}`).expect(200)).body.data;
    expect(detail.owner.phone).toBeUndefined();
  });

  it('a video tour puts the listing in the feed', async () => {
    const seller = await person('Vendeur', '+237670000060');
    const start = await seller.post('/api/v1/uploads/videos', { fileName: 'visite.mp4', contentType: 'video/mp4', sizeBytes: 20 * 1024 * 1024 }).expect(201);
    expect(start.body.data).toMatchObject({ parts: 3, partSize: 8 * 1024 * 1024 });
    const other = await person('Autre', '+237670000061');
    await other.post('/api/v1/uploads/videos/part', { key: start.body.data.key, uploadId: start.body.data.uploadId, partNumber: 1 }).expect(403);
    const created = await seller.post('/api/v1/listings', { ...house, videoKey: start.body.data.key }).expect(201);
    const feed = (await client().get('/api/v1/listings/feed').expect(200)).body.data;
    expect(feed[0]).toMatchObject({ id: created.body.data.id, hasVideo: true });
  });

  it('pausing hides it; favourites and contacts reach the owner', async () => {
    const seller = await person('Vendeur', '+237670000060');
    const buyer = await person('Acheteur', '+237670000062');
    const created = await seller.post('/api/v1/listings', { ...house, photoKeys: [userFile(seller.id, 'a.jpg')] }).expect(201);
    const id = created.body.data.id;
    await buyer.post(`/api/v1/listings/${id}/favorite`).expect(204);
    expect((await buyer.get('/api/v1/listings').expect(200)).body.data[0].favorite).toBe(true);
    const contact = await buyer.post(`/api/v1/listings/${id}/contacts`, { kind: 'CALL' }).expect(201);
    expect(contact.body.data.phone).toBe('+237670000060');
    await buyer.post(`/api/v1/listings/${id}/contacts`, { kind: 'VISIT' }).expect(400);
    await buyer.post(`/api/v1/listings/${id}/contacts`, { kind: 'VISIT', visitAt: '2027-01-15' }).expect(201);
    await buyer.get(`/api/v1/listings/${id}`).expect(200);
    const mine = (await seller.get('/api/v1/listings/mine').expect(200)).body.data[0];
    expect(mine).toMatchObject({ contacts: 1, visits: 1, views: 1 });
    expect((await unread(seller)).map((n) => n.kind)).toEqual(expect.arrayContaining(['LISTING_CALL', 'LISTING_VISIT']));
    await buyer.patch(`/api/v1/listings/${id}`, { status: 'PAUSED' }).expect(404);
    await seller.patch(`/api/v1/listings/${id}`, { status: 'PAUSED' }).expect(200);
    expect((await client().get('/api/v1/listings').expect(200)).body.data).toHaveLength(0);
    await client().get(`/api/v1/listings/${id}`).expect(404);
    expect((await buyer.get('/api/v1/listings/favorites').expect(200)).body.data).toHaveLength(1);
  });

  it('an alert tells the searcher about a matching listing', async () => {
    const searcher = await person('Chercheur', '+237670000063');
    await searcher.post('/api/v1/listings/searches', { label: 'Maison à Yaoundé', sale: true, city: 'Yaoundé', maxPrice: 100_000_000 }).expect(201);
    await searcher.post('/api/v1/listings/searches', { label: 'Location', sale: false }).expect(201);
    const seller = await person('Vendeur', '+237670000060');
    await seller.post('/api/v1/listings', { ...house, photoKeys: [userFile(seller.id, 'a.jpg')] }).expect(201);
    const alerts = (await unread(searcher)).filter((n) => n.kind === 'LISTING_MATCH');
    expect(alerts).toHaveLength(1);
    const searches = (await searcher.get('/api/v1/listings/searches').expect(200)).body.data;
    expect(searches.find((s: { label: string }) => s.label === 'Maison à Yaoundé').fresh).toBe(1);
  });
});
