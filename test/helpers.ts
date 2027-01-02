import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { setFirebaseKeySet } from '../src/common/middleware/auth.js';
import { setStorage, type Storage } from '../src/lib/storage.js';

if (!process.env.DATABASE_URL?.includes('localhost:54329')) throw new Error('The tests run only on the local test database.');

// Tokens signed here stand for Firebase's.
const { publicKey, privateKey } = await generateKeyPair('RS256');
setFirebaseKeySet(createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' }] }));

/** Files "sent" to storage: key and size. */
export const files = new Map<string, number>();
const memory: Storage = {
  presignPut: async (key) => `https://storage.test/put/${key}`,
  presignGet: async (key) => `https://storage.test/get/${key}`,
  size: async (key) => files.get(key) ?? null,
  startMultipart: async () => 'upload-1234',
  presignPart: async (_key, _id, n) => `https://storage.test/part/${n}`,
  completeMultipart: async () => {},
  abortMultipart: async () => {},
};
setStorage(memory);

export async function tokenFor(uid: string, claims: Record<string, unknown>) {
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://securetoken.google.com/watome-test').setAudience('watome-test').setSubject(uid).setIssuedAt().setExpirationTime('1h').sign(privateKey);
}

export function client(token?: string) {
  const sign = (test: request.Test) => (token ? test.set('Authorization', `Bearer ${token}`) : test);
  return {
    get: (url: string) => sign(request(app).get(url)),
    post: (url: string, body: object = {}) => sign(request(app).post(url)).send(body),
    patch: (url: string, body: object = {}) => sign(request(app).patch(url)).send(body),
    put: (url: string, body: object = {}) => sign(request(app).put(url)).send(body),
    delete: (url: string) => sign(request(app).delete(url)),
  };
}

export type Person = ReturnType<typeof client> & { id: string; name: string; phone: string };

/** Someone signed in with their phone; the account is created on the first request. */
export async function person(name: string, phone: string): Promise<Person> {
  const c = client(await tokenFor(`uid${phone}`, { phone_number: phone, name }));
  const me = await c.get('/api/v1/me').expect(200);
  return { ...c, id: me.body.data.id, name, phone };
}

export async function resetDb() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);
  files.clear();
}

/** A site with its owner, and people added with a role. */
export async function site(budget = 30_000_000) {
  const owner = await person('Paul Mbarga', '+237670000001');
  const created = await owner.post('/api/v1/projects', { name: 'Villa Bonamoussadi', budget, placeLabel: 'Bonamoussadi, Douala' }).expect(201);
  const id: string = created.body.data.id;
  const add = async (name: string, phone: string, role: string, financeAccess = false) => {
    const p = await person(name, phone);
    await owner.post(`/api/v1/projects/${id}/members`, { phone, role, financeAccess }).expect(201);
    return p;
  };
  return { owner, id, url: `/api/v1/projects/${id}`, add };
}

/** A file already sent to the site's folder. */
export function siteFile(projectId: string, name: string, size = 1000) {
  const key = `watome/projects/${projectId}/${name}`;
  files.set(key, size);
  return key;
}

export function userFile(userId: string, name: string, size = 1000) {
  const key = `watome/users/${userId}/media/${name}`;
  files.set(key, size);
  return key;
}

export async function unread(p: Person) {
  const res = await p.get('/api/v1/me/notifications?unread=1').expect(200);
  return res.body.data as { kind: string; title: string; body: string }[];
}
