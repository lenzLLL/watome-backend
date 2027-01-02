import { beforeEach, describe, expect, it } from 'vitest';
import { resetDb, site, siteFile, unread } from './helpers.js';

beforeEach(resetDb);

async function team() {
  const s = await site(30_000_000);
  const chief = await s.add('Jean Chef', '+237670000002', 'SITE_MANAGER');
  return { ...s, chief };
}

describe('money on site', () => {
  it('money sent to the site manager counts once they confirm receiving it', async () => {
    const { owner, chief, url } = await team();
    const sent = await owner.post(`${url}/transfers`, { amount: 500_000, channel: 'Orange Money', receiverId: chief.id }).expect(201);
    let cash = (await owner.get(`${url}/cash`).expect(200)).body.data;
    expect(cash).toMatchObject({ received: 0, onSite: 0, awaitingReceipt: { amount: 500_000, count: 1 }, leftToFund: 29_500_000 });
    expect((await unread(chief))[0].body).toContain('500 000 FCFA');
    // The sender cannot say the money arrived.
    await owner.post(`${url}/transfers/${sent.body.data.id}/confirm`, { received: true }).expect(403);
    await chief.post(`${url}/transfers/${sent.body.data.id}/confirm`, { received: true }).expect(200);
    await chief.post(`${url}/transfers/${sent.body.data.id}/confirm`, { received: true }).expect(409);
    cash = (await chief.get(`${url}/cash`).expect(200)).body.data;
    expect(cash).toMatchObject({ received: 500_000, onSite: 500_000, awaitingReceipt: { amount: 0 } });
    expect((await unread(owner)).map((n) => n.kind)).toContain('FUNDS_RECEIVED');
  });

  it('a transfer that did not arrive is disputed with a reason, and the sender note is kept', async () => {
    const { owner, chief, url } = await team();
    const sent = await owner.post(`${url}/transfers`, { amount: 200_000, channel: 'MTN MoMo', receiverId: chief.id, note: 'Pour le ciment' }).expect(201);
    await chief.post(`${url}/transfers/${sent.body.data.id}/confirm`, { received: false }).expect(400);
    const disputed = await chief.post(`${url}/transfers/${sent.body.data.id}/confirm`, { received: false, note: 'Rien reçu' }).expect(200);
    expect(disputed.body.data.status).toBe('DISPUTED');
    expect(disputed.body.data.note).toContain('Pour le ciment');
  });

  it('refuses a transfer to someone who does not handle the site money', async () => {
    const { owner, url, add } = await team();
    const worker = await add('Samuel Etoa', '+237670000006', 'WORKER');
    await owner.post(`${url}/transfers`, { amount: 10_000, channel: 'Espèces', receiverId: worker.id }).expect(400);
    await owner.post(`${url}/transfers`, { amount: 10_000, channel: 'Espèces', receiverId: owner.id }).expect(400);
  });

  it('an expense from the site waits for the owner, who cannot be bypassed', async () => {
    const { owner, chief, url, id } = await team();
    const receipt = siteFile(id, 'recu.jpg');
    const created = await chief.post(`${url}/expenses`, { title: 'Ciment 20 sacs', amount: 100_000, supplier: 'Quincaillerie', receiptKey: receipt }).expect(201);
    expect(created.body.data.status).toBe('PENDING');
    expect(created.body.data.receiptUrl).toContain('recu.jpg');
    expect((await unread(owner)).map((n) => n.kind)).toContain('EXPENSE_TO_REVIEW');
    await chief.patch(`${url}/expenses/${created.body.data.id}/review`, { decision: 'APPROVED' }).expect(403);
    await owner.patch(`${url}/expenses/${created.body.data.id}/review`, { decision: 'NEEDS_INFO' }).expect(400);
    await owner.patch(`${url}/expenses/${created.body.data.id}/review`, { decision: 'NEEDS_INFO', note: 'Quel fournisseur ?' }).expect(200);
    await chief.post(`${url}/expenses/${created.body.data.id}/reply`, { note: 'Quincaillerie du marché' }).expect(200);
    await owner.patch(`${url}/expenses/${created.body.data.id}/review`, { decision: 'APPROVED' }).expect(200);
    await owner.patch(`${url}/expenses/${created.body.data.id}/review`, { decision: 'REJECTED', note: 'non' }).expect(409);
    const own = await owner.post(`${url}/expenses`, { title: 'Permis', amount: 50_000 }).expect(201);
    expect(own.body.data.status).toBe('APPROVED');
    const cash = (await owner.get(`${url}/cash`)).body.data;
    expect(cash.spent).toBe(150_000);
  });

  it('a request for money is answered by a transfer, once', async () => {
    const { owner, chief, url } = await team();
    const asked = await chief.post(`${url}/fund-requests`, { amount: 300_000, reason: 'Paie des ouvriers' }).expect(201);
    await chief.post(`${url}/fund-requests/${asked.body.data.id}/refuse`, { note: 'non' }).expect(403);
    await owner.post(`${url}/transfers`, { amount: 300_000, channel: 'Orange Money', receiverId: chief.id, fundRequestId: asked.body.data.id }).expect(201);
    await owner.post(`${url}/transfers`, { amount: 300_000, channel: 'Orange Money', receiverId: chief.id, fundRequestId: asked.body.data.id }).expect(409);
    const requests = (await owner.get(`${url}/fund-requests`)).body.data;
    expect(requests[0]).toMatchObject({ status: 'SENT', amount: 300_000 });
    expect(requests[0].transfer.amount).toBe(300_000);
  });

  it('an invoice is paid when its payments cover it', async () => {
    const { owner, url } = await team();
    const invoice = await owner.post(`${url}/invoices`, { supplier: 'Plomberie Ngono', amount: 1_600_000 }).expect(201);
    await owner.post(`${url}/payments`, { invoiceId: invoice.body.data.id, payee: 'Plomberie Ngono', amount: 600_000, means: 'Virement' }).expect(201);
    expect((await owner.get(`${url}/invoices`)).body.data[0]).toMatchObject({ status: 'PENDING', paid: 600_000, left: 1_000_000 });
    await owner.post(`${url}/payments`, { invoiceId: invoice.body.data.id, payee: 'Plomberie Ngono', amount: 1_000_000, means: 'Virement' }).expect(201);
    expect((await owner.get(`${url}/invoices`)).body.data[0]).toMatchObject({ status: 'PAID', left: 0 });
  });

  it('keeps money events out of the activity of those who do not see the money', async () => {
    const { owner, chief, url, add } = await team();
    const worker = await add('Samuel Etoa', '+237670000006', 'WORKER');
    await owner.post(`${url}/transfers`, { amount: 100_000, channel: 'Espèces', receiverId: chief.id }).expect(201);
    const mine = (await owner.get(`${url}/activity`)).body.data.map((e: { action: string }) => e.action);
    const theirs = (await worker.get(`${url}/activity`)).body.data.map((e: { action: string }) => e.action);
    expect(mine).toContain('FUNDS_SENT');
    expect(theirs).not.toContain('FUNDS_SENT');
  });
});
