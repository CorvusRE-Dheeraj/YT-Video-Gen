/**
 * Self-contained API for Playwright: throwaway embedded PostgreSQL (port 5435,
 * deleted on exit), migrations, demo mode, inline queue, temp storage, API on
 * port 4100. Never touches the development database and never calls paid APIs.
 */
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

const root = resolve(import.meta.dirname, '..');
const PG_PORT = Number(process.env.E2E_PG_PORT ?? 5435);
const API_PORT = Number(process.env.E2E_API_PORT ?? 4100);
const FRONTEND_URL = process.env.E2E_FRONTEND_URL ?? 'http://localhost:5174';

async function main() {
  const dir = resolve(root, '.local/pge2e');
  rmSync(dir, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: dir,
    port: PG_PORT,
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
  await pg.createDatabase('studio_e2e');
  const DATABASE_URL = `postgresql://studio:studio@127.0.0.1:${PG_PORT}/studio_e2e?schema=public`;
  execSync('npx prisma migrate deploy', { cwd: root, env: { ...process.env, DATABASE_URL }, stdio: 'pipe' });

  const tmp = mkdtempSync(join(tmpdir(), 'studio-e2e-'));
  // Piper: a throwaway home with one voice, synthesised by the deterministic fake CLI (no Python needed).
  const piperModels = join(tmp, 'piper', 'models');
  mkdirSync(piperModels, { recursive: true });
  writeFileSync(join(piperModels, 'en_US-ljspeech-medium.onnx'), Buffer.alloc(1024 * 1024 + 1));
  writeFileSync(
    join(piperModels, 'en_US-ljspeech-medium.onnx.json'),
    JSON.stringify({
      audio: { sample_rate: 22050 },
      num_speakers: 1,
      language: { code: 'en_US', name_english: 'English', country_english: 'United States' },
    }),
  );
  writeFileSync(join(piperModels, 'en_US-ljspeech-medium.MODEL_CARD'), '# Model card\n* License: public domain\n');
  Object.assign(process.env, {
    PIPER_HOME: join(tmp, 'piper'),
    PIPER_DEFAULT_VOICE: 'en_US-ljspeech-medium',
    NODE_ENV: 'test',
    PORT: String(API_PORT),
    DATABASE_URL,
    QUEUE_DRIVER: 'inline',
    AUTH_SECRET: randomBytes(32).toString('hex'),
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    FRONTEND_URL,
    API_URL: `http://localhost:${API_PORT}`,
    DEMO_MODE: 'true',
    ALLOW_REGISTRATION: 'false',
    STORAGE_PROVIDER: 'local',
    STORAGE_LOCAL_ROOT: join(tmp, 'storage'),
    WORK_DIR: join(tmp, 'work'),
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    WIKIMEDIA_CONTACT: '',
    LOG_LEVEL: process.env.E2E_LOG_LEVEL ?? 'warn',
  });

  const { loadEnv } = await import('../apps/api/src/config/env.js');
  const { createContext } = await import('../apps/api/src/context.js');
  const { createRuntime, startInlineWorker } = await import('../apps/api/src/bootstrap.js');
  const { createApp } = await import('../apps/api/src/app.js');
  const ctx = createContext({ env: loadEnv(process.env) });
  ctx.piper.useRuntimeForTests({ command: process.execPath, args: [resolve(root, 'tests/fixtures/fake-piper.mjs')] });
  const runtime = createRuntime(ctx);
  const stop = await startInlineWorker(ctx, runtime);
  const server = createApp(ctx, runtime).listen(API_PORT, () => console.log(`E2E API ready on http://localhost:${API_PORT}`));
  server.requestTimeout = 0;

  const shutdown = async () => {
    server.close();
    await stop().catch(() => undefined);
    await ctx.prisma.$disconnect().catch(() => undefined);
    await pg.stop().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
