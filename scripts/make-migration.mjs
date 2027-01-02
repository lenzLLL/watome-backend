// Writes the SQL that brings the existing migrations up to prisma/schema.prisma,
// using a throwaway local PostgreSQL as Prisma's shadow database (never Neon).
// Usage: node scripts/make-migration.mjs <name>
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

const name = process.argv[2];
if (!name || !/^[a-z0-9_]+$/.test(name)) throw new Error('Give the migration a name: lowercase letters, digits and _.');

const port = 54330;
const dir = path.resolve('.shadow-pg');
rmSync(dir, { recursive: true, force: true });
const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'watome', password: 'watome', port, persistent: false, onLog: () => {} });
await pg.initialise();
await pg.start();
try {
  await pg.createDatabase('shadow');
  const shadow = `postgresql://watome:watome@localhost:${port}/shadow`;
  const sql = execFileSync(process.execPath, [path.resolve('node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-migrations', 'prisma/migrations', '--to-schema-datamodel', 'prisma/schema.prisma', '--shadow-database-url', shadow, '--script'], {
    env: { ...process.env, DATABASE_URL: shadow },
    encoding: 'utf8',
  });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const folder = path.resolve('prisma/migrations', `${stamp}_${name}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'migration.sql'), sql, 'utf8');
  console.log(`Wrote ${path.relative(process.cwd(), folder)}/migration.sql (${sql.split('\n').length} lines)`);
} finally {
  await pg.stop();
}
