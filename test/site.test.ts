import { beforeEach, describe, expect, it } from 'vitest';
import { resetDb, site, siteFile, unread } from './helpers.js';

beforeEach(resetDb);

describe('daily work', () => {
  it('the person doing a task moves it forward, but only the site renames it', async () => {
    const { owner, url, add } = await site();
    const worker = await add('Samuel Etoa', '+237670000006', 'WORKER');
    const task = await owner.post(`${url}/tasks`, { title: 'Coffrer la dalle', assigneeId: worker.id, dueAt: '2027-01-10' }).expect(201);
    expect((await unread(worker))[0].kind).toBe('TASK_ASSIGNED');
    await worker.patch(`${url}/tasks/${task.body.data.id}`, { title: 'Autre' }).expect(403);
    await worker.patch(`${url}/tasks/${task.body.data.id}`, { status: 'BLOCKED' }).expect(400);
    const blocked = await worker.patch(`${url}/tasks/${task.body.data.id}`, { status: 'BLOCKED', blockedBy: 'Pas de planches' }).expect(200);
    expect(blocked.body.data.blockedBy).toBe('Pas de planches');
    const done = await worker.patch(`${url}/tasks/${task.body.data.id}`, { status: 'DONE' }).expect(200);
    expect(done.body.data.blockedBy).toBeNull();
  });

  it('the stock never goes below zero and warns when it runs low', async () => {
    const { owner, url, add } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    const cement = await chief.post(`${url}/stock`, { name: 'Ciment', unit: 'sacs', quantity: 20, minStock: 5 }).expect(201);
    await chief.post(`${url}/stock/${cement.body.data.id}/movements`, { delta: -30 }).expect(409);
    const left = await chief.post(`${url}/stock/${cement.body.data.id}/movements`, { delta: -16, note: 'Dalle' }).expect(200);
    expect(left.body.data).toMatchObject({ quantity: 4, low: true });
    expect((await unread(owner)).map((n) => n.kind)).toContain('STOCK_LOW');
  });

  it('a received order enters the stock', async () => {
    const { url, add } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    const order = await chief.post(`${url}/orders`, { title: 'Fer de 10', supplier: 'Quincaillerie', amount: 450_000 }).expect(201);
    await chief.patch(`${url}/orders/${order.body.data.id}`, { status: 'DISCREPANCY' }).expect(400);
    await chief.patch(`${url}/orders/${order.body.data.id}`, { status: 'RECEIVED', stock: { name: 'Fer de 10', unit: 'barres', quantity: 50 } }).expect(200);
    const stock = (await chief.get(`${url}/stock`)).body.data;
    expect(stock[0]).toMatchObject({ name: 'Fer de 10', quantity: 50 });
    await chief.patch(`${url}/orders/${order.body.data.id}`, { status: 'RECEIVED' }).expect(409);
  });

  it('keeps photos and reports inside the site folder', async () => {
    const { owner, url, id } = await site();
    await owner.post(`${url}/photos`, { key: 'watome/projects/another/x.jpg' }).expect(400);
    const photo = await owner.post(`${url}/photos`, { key: siteFile(id, 'dalle.jpg'), caption: 'Dalle coulée', stage: 'Dalle et chaînage' }).expect(201);
    expect(photo.body.data.url).toContain('dalle.jpg');
    const report = await owner.post(`${url}/reports`, { summary: 'Dalle coulée ce matin', photoKeys: [siteFile(id, 'r.jpg')], workforce: 8 }).expect(201);
    expect(report.body.data.photoUrls).toHaveLength(1);
    const upload = await owner.post(`${url}/uploads`, { fileName: 'plan.pdf', contentType: 'application/pdf', sizeBytes: 2000 }).expect(201);
    expect(upload.body.data.key.startsWith(`watome/projects/${id}/`)).toBe(true);
  });
});

describe('team and attendance', () => {
  it('records a day, locks it once validated, and counts what is owed', async () => {
    const { owner, url, add } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    const samuel = await chief.post(`${url}/workers`, { name: 'Samuel Etoa', trade: 'Maçon', dailyRate: 6000 }).expect(201);
    const luc = await chief.post(`${url}/workers`, { name: 'Luc Ayissi', trade: 'Manœuvre', dailyRate: 4000 }).expect(201);
    await chief.put(`${url}/attendance/2027-01-04`, { entries: [{ workerId: samuel.body.data.id, status: 'PRESENT', arrival: '7:05' }, { workerId: luc.body.data.id, status: 'HALF_DAY' }] }).expect(200);
    await chief.put(`${url}/attendance/2027-01-05`, { entries: [{ workerId: samuel.body.data.id, status: 'LATE', arrival: '8:10' }, { workerId: luc.body.data.id, status: 'ABSENT' }] }).expect(200);
    const validated = await chief.post(`${url}/attendance/2027-01-05/validate`).expect(200);
    expect(validated.body.data.totals).toMatchObject({ workers: 2, late: 1, absent: 1 });
    await chief.put(`${url}/attendance/2027-01-05`, { entries: [{ workerId: luc.body.data.id, status: 'PRESENT' }] }).expect(409);
    const month = (await owner.get(`${url}/attendance-summary?period=2027-01`).expect(200)).body.data;
    expect(month.total).toBe(6000 * 2 + 2000);
    await chief.put(`${url}/attendance/2027-01-06`, { entries: [{ workerId: 'not-a-worker', status: 'PRESENT' }] }).expect(400);
  });

  it('hides the daily rates from those who do not see the money', async () => {
    const { url, add } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    const expert = await add('Alice Expert', '+237670000003', 'EXPERT');
    await chief.post(`${url}/workers`, { name: 'Samuel Etoa', trade: 'Maçon', dailyRate: 6000 }).expect(201);
    expect((await chief.get(`${url}/workers`)).body.data[0].dailyRate).toBe(6000);
    expect((await expert.get(`${url}/workers`)).body.data[0].dailyRate).toBeNull();
  });
});

describe('documents and quality', () => {
  it('a plan waits for the expert, who approves each version', async () => {
    const { owner, url, id, add } = await site();
    const expert = await add('Alice Expert', '+237670000003', 'EXPERT');
    await owner.post(`${url}/documents`, { title: 'Plan RDC', key: `watome/projects/${id}/absent.pdf`, fileName: 'plan.pdf' }).expect(400);
    const plan = await owner.post(`${url}/documents`, { title: 'Plan RDC', category: 'PLAN', key: siteFile(id, 'plan-v1.pdf', 52000), fileName: 'plan.pdf' }).expect(201);
    expect(plan.body.data.latest).toMatchObject({ number: 1, reviewStatus: 'PENDING', sizeBytes: 52000 });
    expect((await unread(expert)).map((n) => n.kind)).toContain('PLAN_TO_REVIEW');
    await owner.patch(`${url}/documents/${plan.body.data.id}/versions/1/review`, { decision: 'APPROVED' }).expect(403);
    await expert.patch(`${url}/documents/${plan.body.data.id}/versions/1/review`, { decision: 'CHANGES_REQUESTED', note: 'Cote manquante' }).expect(200);
    const v2 = await owner.post(`${url}/documents/${plan.body.data.id}/versions`, { key: siteFile(id, 'plan-v2.pdf'), fileName: 'plan.pdf' }).expect(201);
    expect(v2.body.data.number).toBe(2);
    await expert.patch(`${url}/documents/${plan.body.data.id}/versions/2/review`, { decision: 'APPROVED' }).expect(200);
    const doc = (await owner.get(`${url}/documents/${plan.body.data.id}`)).body.data;
    expect(doc.versions.map((v: { reviewStatus: string }) => v.reviewStatus)).toEqual(['APPROVED', 'CHANGES_REQUESTED']);
  });

  it('keeps contracts for those who see the money', async () => {
    const { owner, url, id, add } = await site();
    const expert = await add('Alice Expert', '+237670000003', 'EXPERT');
    const contract = await owner.post(`${url}/documents`, { title: 'Contrat plombier', category: 'CONTRACT', key: siteFile(id, 'c.pdf'), fileName: 'c.pdf' }).expect(201);
    expect((await expert.get(`${url}/documents`)).body.data).toHaveLength(0);
    await expert.get(`${url}/documents/${contract.body.data.id}`).expect(404);
    expect((await owner.get(`${url}/documents`)).body.data).toHaveLength(1);
  });

  it('a failed check point becomes a reserve, lifted by the one who raised it', async () => {
    const { url, add } = await site();
    const chief = await add('Jean Chef', '+237670000002', 'SITE_MANAGER');
    const expert = await add('Alice Expert', '+237670000003', 'EXPERT');
    const check = await expert.post(`${url}/checks`, { title: 'Ferraillage dalle', stage: 'Dalle', items: ['Enrobage', 'Espacement'] }).expect(201);
    await expert.post(`${url}/checks/${check.body.data.id}/complete`).expect(409);
    await expert.patch(`${url}/checks/${check.body.data.id}/items`, { items: [{ position: 1, result: 'OK' }, { position: 2, result: 'KO', note: 'Trop espacé' }] }).expect(200);
    await expert.post(`${url}/checks/${check.body.data.id}/complete`).expect(200);
    const [reserve] = (await chief.get(`${url}/reserves`)).body.data;
    expect(reserve).toMatchObject({ title: 'Ferraillage dalle : Espacement', status: 'OPEN', detail: 'Trop espacé' });
    await chief.patch(`${url}/reserves/${reserve.id}`, { status: 'IN_PROGRESS' }).expect(200);
    await chief.patch(`${url}/reserves/${reserve.id}`, { status: 'LIFTED' }).expect(403);
    const lifted = await expert.patch(`${url}/reserves/${reserve.id}`, { status: 'LIFTED' }).expect(200);
    expect(lifted.body.data.liftedAt).not.toBeNull();
  });
});

describe('building and land', () => {
  it('levels, rooms and network photos before the walls close', async () => {
    const { owner, url, id } = await site();
    const level = await owner.post(`${url}/levels`, { code: 'RDC', name: 'Rez-de-chaussée', rooms: ['Salon', 'Cuisine'] }).expect(201);
    const kitchen = level.body.data.rooms.find((r: { name: string }) => r.name === 'Cuisine');
    await owner.post(`${url}/network-photos`, { roomId: kitchen.id, kind: 'WATER', key: siteFile(id, 'eau.jpg') }).expect(201);
    const levels = (await owner.get(`${url}/levels`)).body.data;
    expect(levels[0].rooms.find((r: { name: string }) => r.name === 'Cuisine').networkPhotos).toMatchObject({ WATER: 1, ELECTRICITY: 0 });
    await owner.put(`${url}/land`, { titleNumber: 'TF 1234/W', areaM2: 500 }).expect(200);
    await owner.put(`${url}/land/markers/B1`, { latitude: 4.05, longitude: 9.7 }).expect(200);
    const land = (await owner.get(`${url}/land`)).body.data;
    expect(land.land.titleNumber).toBe('TF 1234/W');
    expect(land.markers).toHaveLength(1);
  });
});
