/**
 * Creates .env from .env.example with freshly generated development secrets
 * (only when .env does not exist), then validates the configuration and
 * reports which optional integrations are configured. Never prints secrets.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';

const ENV_FILE = '.env';

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m?.[1]) out[m[1]] = (m[2] ?? '').replace(/^["']|["']$/g, '');
  }
  return out;
}

function probe(host: string, port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const s = createConnection({ host, port, timeout: 1500 });
    s.once('connect', () => {
      s.destroy();
      resolveProbe(true);
    });
    s.once('error', () => resolveProbe(false));
    s.once('timeout', () => {
      s.destroy();
      resolveProbe(false);
    });
  });
}

async function main() {
  if (!existsSync(ENV_FILE)) {
    const template = readFileSync('.env.example', 'utf8')
      .replace(/^AUTH_SECRET=.*$/m, `AUTH_SECRET=${randomBytes(48).toString('base64url')}`)
      .replace(/^ENCRYPTION_KEY=.*$/m, `ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`);
    writeFileSync(ENV_FILE, template, { encoding: 'utf8', flag: 'wx' });
    console.log('Created .env with random development secrets.');
  }
  const vars = parseEnv(readFileSync(ENV_FILE, 'utf8'));
  for (const [k, v] of Object.entries(vars)) process.env[k] ??= v;
  const { loadEnv, googleOAuthConfigured } = await import('../apps/api/src/config/env.js');
  const e = loadEnv(process.env);
  const issues: string[] = [];
  if (/change-me/.test(e.AUTH_SECRET) || /change-me/.test(e.ENCRYPTION_KEY))
    issues.push('AUTH_SECRET / ENCRYPTION_KEY still contain placeholder values');
  const key = /^[0-9a-f]{64}$/i.test(e.ENCRYPTION_KEY) ? Buffer.from(e.ENCRYPTION_KEY, 'hex') : Buffer.from(e.ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) issues.push('ENCRYPTION_KEY must decode to exactly 32 bytes');

  const db = new URL(e.DATABASE_URL);
  const dbUp = await probe(db.hostname, Number(db.port || 5432));
  let redisUp = false;
  if (e.QUEUE_DRIVER === 'bullmq') {
    const r = new URL(e.REDIS_URL);
    redisUp = await probe(r.hostname, Number(r.port || 6379));
  }

  console.log('Configuration');
  console.log(`  NODE_ENV           ${e.NODE_ENV}`);
  console.log(`  Database           ${db.hostname}:${db.port || 5432}${db.pathname}  ${dbUp ? 'reachable' : 'NOT reachable'}`);
  console.log(
    `  Queue driver       ${e.QUEUE_DRIVER}${e.QUEUE_DRIVER === 'bullmq' ? `  (Redis ${redisUp ? 'reachable' : 'NOT reachable'})` : ' (jobs run inside the API process)'}`,
  );
  console.log(`  Initial mode       ${e.DEMO_MODE ? 'DEMO' : 'REAL'}`);
  console.log(`  Storage            ${e.STORAGE_PROVIDER}`);
  console.log(
    `  YouTube OAuth      ${googleOAuthConfigured(e) ? 'configured' : 'not configured (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)'}`,
  );
  if (!dbUp) issues.push('Database not reachable - run `npm run services:db` or start PostgreSQL');
  if (e.QUEUE_DRIVER === 'bullmq' && !redisUp)
    issues.push('Redis not reachable - start Redis/Memurai or set QUEUE_DRIVER=inline for single-process development');
  if (issues.length) {
    console.log('\nAttention:');
    for (const i of issues) console.log(`  - ${i}`);
    process.exitCode = 1;
  } else {
    console.log('\nAll checks passed.');
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
