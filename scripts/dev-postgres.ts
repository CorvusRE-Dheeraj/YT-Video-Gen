/**
 * Local PostgreSQL for development on machines without Docker or a native
 * PostgreSQL install. Uses the `embedded-postgres` package (real PostgreSQL
 * binaries) with data persisted in .local/pgdata.
 *
 *   npm run services:db          # start; Ctrl+C to stop
 *
 * Connection: postgresql://studio:studio@127.0.0.1:5433/studio
 */
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

const port = Number(process.env.EMBEDDED_PG_PORT ?? 5433);
const dataDir = resolve(process.env.EMBEDDED_PG_DIR ?? '.local/pgdata');
const databases = (process.env.EMBEDDED_PG_DATABASES ?? 'studio,studio_test')
  .split(',')
  .map((d) => d.trim())
  .filter(Boolean);

async function main() {
  const fresh = !existsSync(resolve(dataDir, 'PG_VERSION'));
  mkdirSync(resolve(dataDir, '..'), { recursive: true });
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: 'studio',
    password: 'studio',
    authMethod: 'scram-sha-256',
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => undefined,
    onError: (e) => console.error('[postgres]', e instanceof Error ? e.message : String(e)),
  });
  if (fresh) {
    console.log(`Initialising PostgreSQL cluster in ${dataDir} ...`);
    await pg.initialise();
  }
  await pg.start();
  for (const db of databases) {
    try {
      await pg.createDatabase(db);
      console.log(`Created database ${db}`);
    } catch {
      // already exists
    }
  }
  console.log(`PostgreSQL ready on 127.0.0.1:${port} (databases: ${databases.join(', ')}). Press Ctrl+C to stop.`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping PostgreSQL ...');
    await pg.stop().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  // Keep the process alive.
  setInterval(() => undefined, 1 << 30);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
