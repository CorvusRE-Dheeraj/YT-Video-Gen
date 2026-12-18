import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TEST_DB_PORT = Number(process.env.TEST_DB_PORT ?? 5434);

export function testDatabaseUrl(): string {
  return process.env.TEST_DATABASE_URL ?? `postgresql://studio:studio@127.0.0.1:${TEST_DB_PORT}/studio_it?schema=public`;
}

export const FRONTEND_URL = 'http://localhost:5173';

/**
 * Environment for the API under test: demo mode, inline queue (no Redis),
 * temporary storage, and no Google/YouTube credentials, so no request can
 * reach a paid provider.
 */
export function applyTestEnv(): void {
  const tmp = mkdtempSync(join(tmpdir(), 'studio-it-'));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: testDatabaseUrl(),
    QUEUE_DRIVER: 'inline',
    AUTH_SECRET: randomBytes(32).toString('hex'),
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    FRONTEND_URL,
    API_URL: 'http://localhost:4000',
    DEMO_MODE: 'true',
    ALLOW_REGISTRATION: 'false',
    STORAGE_PROVIDER: 'local',
    STORAGE_LOCAL_ROOT: join(tmp, 'storage'),
    WORK_DIR: join(tmp, 'work'),
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    WIKIMEDIA_CONTACT: '',
    LOG_LEVEL: 'silent',
    DEFAULT_TIMEZONE: 'UTC',
  });
}
