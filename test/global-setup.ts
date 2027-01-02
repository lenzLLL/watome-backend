import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

// A throwaway PostgreSQL 17 on this machine: the tests never touch the Neon database.
export const TEST_PORT = 54329;
export const TEST_DATABASE_URL = `postgresql://watome:watome@localhost:${TEST_PORT}/watome_test?schema=public`;

export default async function setup() {
  const dir = path.resolve('.test-pg');
  rmSync(dir, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'watome', password: 'watome', port: TEST_PORT, persistent: false, onLog: () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('watome_test');
  if (!TEST_DATABASE_URL.includes(`localhost:${TEST_PORT}`)) throw new Error('Refusing to migrate anything but the local test database.');
  // The variable set here wins over the .env file, which points at production.
  execFileSync(process.execPath, [path.resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    stdio: 'pipe',
  });
  return async () => {
    await pg.stop();
  };
}
