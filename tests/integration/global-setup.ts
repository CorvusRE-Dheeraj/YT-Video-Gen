/**
 * Starts a throwaway PostgreSQL (embedded-postgres, real binaries) for the
 * integration suite and applies the Prisma migrations. Data lives in
 * .local/pgtest and is deleted on teardown. Set TEST_DATABASE_URL to use an
 * existing database instead (e.g. the postgres service in CI).
 */
import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { TEST_DB_PORT, testDatabaseUrl } from './env';

export default async function setup(): Promise<() => Promise<void>> {
  const root = resolve(import.meta.dirname, '..', '..');
  let pg: EmbeddedPostgres | undefined;
  if (!process.env.TEST_DATABASE_URL) {
    const dir = resolve(root, '.local/pgtest');
    rmSync(dir, { recursive: true, force: true });
    pg = new EmbeddedPostgres({
      databaseDir: dir,
      port: TEST_DB_PORT,
      user: 'studio',
      password: 'studio',
      authMethod: 'scram-sha-256',
      persistent: false,
      initdbFlags: ['--encoding=UTF8', '--locale=C'],
      onLog: () => undefined,
      onError: () => undefined,
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase('studio_it');
  }
  execSync('npx prisma migrate deploy', {
    cwd: root,
    env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
    stdio: 'pipe',
  });
  return async () => {
    await pg?.stop();
  };
}
