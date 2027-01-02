import { beforeEach, describe, expect, it } from 'vitest';
import { currentPeriod } from '../src/common/http.js';
import { person, resetDb, site, unread, userFile } from './helpers.js';

beforeEach(resetDb);

async function building() {
  const owner = await person('Paul Mbarga', '+237670000001');
  const created = await owner.post('/api/v1/properties', { name: 'Immeuble Bastos', placeLabel: 'Bastos, Yaoundé', units: [{ code: 'A1', name: 'Appartement A1', rent: 90_000 }, { code: 'B2', name: 'Studio B2', kind: 'STUDIO', rent: 60_000 }] }).expect(201);
  const property = created.body.data;
  const a1 = property.units.find((u: { code: string }) => u.code === 'A1');
  const url = `/api/v1/properties/${property.id}`;
  const lease = await owner.post(`${url}/units/${a1.id}/leases`, { tenantName: 'Awa Njoya', tenantPhone: '+237670000030', startsAt: '2026-06-01' }).expect(201);
  return { owner, url, property, a1, lease: lease.body.data };
}

describe('properties', () => {
  it('rents of the month are created, paid in parts, and give a receipt', async () => {
    const { owner, url, a1 } = await building();
    await owner.post(`${url}/units/${a1.id}/leases`, { tenantName: 'Autre', startsAt: '2026-07-01' }).expect(409);
    const month = (await owner.get(`${url}/rents`).expect(200)).body;
    expect(month.data).toHaveLength(1);
    expect(month.totals).toMatchObject({ period: currentPeriod(), expected: 90_000, paid: 0 });
    const rentId = month.data[0].id;
    await owner.get(`${url}/rents/${rentId}/receipt`).expect(409);
    await owner.post(`${url}/rents/${rentId}/payments`, { amount: 100_000, means: 'Orange Money' }).expect(400);
    expect((await owner.post(`${url}/rents/${rentId}/payments`, { amount: 40_000, means: 'Orange Money' }).expect(200)).body.data.status).toBe('PARTIAL');
    expect((await owner.post(`${url}/rents/${rentId}/payments`, { amount: 50_000, means: 'Espèces' }).expect(200)).body.data.status).toBe('PAID');
    const receipt = (await owner.get(`${url}/rents/${rentId}/receipt`).expect(200)).body.data;
    expect(receipt).toMatchObject({ amount: 90_000, tenant: 'Awa Njoya', landlord: 'Paul Mbarga', unit: { code: 'A1' } });
    expect(receipt.number).toMatch(/^Q-\d{6}-/);
    const list = (await owner.get('/api/v1/properties').expect(200)).body.data;
    expect(list[0]).toMatchObject({ units: 2, occupied: 1, month: { expected: 90_000, paid: 90_000 } });
  });

  it('a tenant joins with a code, sees only their home, and reports a repair', async () => {
    const { owner, url, property, lease } = await building();
    const invite = await owner.post(`${url}/leases/${lease.id}/invite`).expect(201);
    const tenant = await person('Awa Njoya', '+237670000030');
    await tenant.get(url).expect(404);
    await tenant.post(`/api/v1/invitations/${invite.body.data.code}/accept`).expect(200);
    const seen = (await tenant.get(url).expect(200)).body.data;
    expect(seen.role).toBe('TENANT');
    expect(seen.units).toHaveLength(1);
    expect(seen.estimatedValue).toBeUndefined();
    await tenant.get(`${url}/members`).expect(403);
    await tenant.post(`${url}/rents/whatever/payments`, { amount: 1, means: 'x' }).expect(403);
    const repair = await tenant.post(`${url}/maintenance`, { title: 'Fuite sous l’évier', urgent: true, photoKeys: [userFile(tenant.id, 'fuite.jpg')] }).expect(201);
    expect(repair.body.data.unitId).toBe(lease.unitId);
    expect((await unread(owner)).map((n) => n.title)).toContain('Panne urgente');
    await owner.patch(`${url}/maintenance/${repair.body.data.id}`, { status: 'DONE', cost: 15_000 }).expect(200);
    expect((await unread(tenant)).map((n) => n.kind)).toContain('REPAIR_DONE');
    const spaces = (await tenant.get('/api/v1/me/spaces')).body.data;
    expect(spaces.tenancies[0].property.id).toBe(property.id);
  });

  it('a repair can be sent to the craftsmen of a trade', async () => {
    const { owner, url } = await building();
    const plumber = await person('Plomberie Ngono', '+237670000040');
    await plumber.put('/api/v1/services/artisan-profile', { businessName: 'Plomberie Ngono', trades: ['Plomberie'], city: 'Yaoundé' }).expect(200);
    const repair = await owner.post(`${url}/maintenance`, { title: 'Fuite' }).expect(201);
    const sent = await owner.post(`${url}/maintenance/${repair.body.data.id}/service-request`, { trade: 'Plomberie', city: 'Yaoundé' }).expect(201);
    expect(sent.body.data.propertyId).toBeDefined();
    expect((await unread(plumber)).map((n) => n.kind)).toContain('SERVICE_REQUEST');
    await owner.post(`${url}/maintenance/${repair.body.data.id}/service-request`, { trade: 'Plomberie' }).expect(409);
  });

  it('the keys of a finished site make a property, once', async () => {
    const { owner, id, url } = await site();
    const handed = await owner.post(`/api/v1/properties/from-project/${id}`, { kind: 'HOUSE' }).expect(201);
    expect(handed.body.data).toMatchObject({ name: 'Villa Bonamoussadi', projectId: id, placeLabel: 'Bonamoussadi, Douala' });
    expect((await owner.get(url)).body.data.status).toBe('DONE');
    await owner.post(`/api/v1/properties/from-project/${id}`, {}).expect(409);
  });

  it('co-owners vote with their shares', async () => {
    const { owner, url } = await building();
    const sister = await person('Sœur', '+237670000050');
    await owner.patch(`${url}/members/${owner.id}`, { sharePct: 60 }).expect(200);
    await owner.post(`${url}/members`, { phone: '+237670000050', role: 'CO_OWNER', sharePct: 50 }).expect(400);
    await owner.post(`${url}/members`, { phone: '+237670000050', role: 'CO_OWNER', sharePct: 40 }).expect(201);
    const decision = await sister.post(`${url}/decisions`, { title: 'Refaire la toiture', amount: 2_500_000 }).expect(201);
    const first = await sister.post(`${url}/decisions/${decision.body.data.id}/votes`, { choice: 'FOR' }).expect(200);
    expect(first.body.data).toMatchObject({ status: 'OPEN', tally: { for: 40 } });
    const second = await owner.post(`${url}/decisions/${decision.body.data.id}/votes`, { choice: 'FOR' }).expect(200);
    expect(second.body.data.status).toBe('APPROVED');
  });

  it('meter readings show what was used', async () => {
    const { owner, url, a1 } = await building();
    await owner.post(`${url}/units/${a1.id}/meters`, { kind: 'WATER', value: 120.5, readAt: '2026-12-01' }).expect(201);
    await owner.post(`${url}/units/${a1.id}/meters`, { kind: 'WATER', value: 100, readAt: '2027-01-01' }).expect(400);
    const second = await owner.post(`${url}/units/${a1.id}/meters`, { kind: 'WATER', value: 131, readAt: '2027-01-01' }).expect(201);
    expect(second.body.data.used).toBe(10.5);
  });
});
