import type { Express } from 'express';
import request from 'supertest';
import { FRONTEND_URL, applyTestEnv } from './env';

applyTestEnv();

export interface Harness {
  server: Express;
  prisma: import('@prisma/client').PrismaClient;
  /** The app context (for calling services directly in tests). */
  app: import('../../apps/api/src/context').AppContext;
  /** The execution runtime (for firing scheduled runs directly in tests). */
  runtime: import('../../apps/api/src/engine/runtime').ExecutionRuntime;
  close: () => Promise<void>;
}

/** Build the real Express app (same wiring as server.ts) with an inline worker. */
export async function createHarness(): Promise<Harness> {
  const { loadEnv } = await import('../../apps/api/src/config/env');
  const { createContext } = await import('../../apps/api/src/context');
  const { createRuntime, startInlineWorker } = await import('../../apps/api/src/bootstrap');
  const { createApp } = await import('../../apps/api/src/app');
  const { disconnectPrisma } = await import('../../apps/api/src/lib/prisma');
  const ctx = createContext({ env: loadEnv(process.env) });
  const runtime = createRuntime(ctx);
  const stop = await startInlineWorker(ctx, runtime);
  const server = createApp(ctx, runtime);
  return {
    server,
    prisma: ctx.prisma,
    app: ctx,
    runtime,
    close: async () => {
      await stop();
      await disconnectPrisma();
    },
  };
}

/** Wipe every table between test files (keeps the schema). */
export async function resetDatabase(prisma: Harness['prisma']): Promise<void> {
  const rows = await prisma.$queryRaw<
    { tablename: string }[]
  >`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (rows.length) await prisma.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

/** A cookie-keeping client that sends the CSRF header and allowed Origin like the web app. */
export function client(server: Express) {
  const agent = request.agent(server);
  const h = <T extends request.Test>(t: T) => t.set('x-studio-csrf', '1').set('Origin', FRONTEND_URL);
  return {
    agent,
    get: (p: string) => h(agent.get(`/api${p}`)),
    post: (p: string, body?: object) => h(agent.post(`/api${p}`)).send(body ?? {}),
    put: (p: string, body?: object) => h(agent.put(`/api${p}`)).send(body ?? {}),
    patch: (p: string, body?: object) => h(agent.patch(`/api${p}`)).send(body ?? {}),
    delete: (p: string) => h(agent.delete(`/api${p}`)),
  };
}
export type Client = ReturnType<typeof client>;

export const ADMIN = { name: 'Test Admin', email: 'admin@studio.test', password: 'Integration-Test-Pass-42' };

export async function registerAdmin(c: Client) {
  const res = await c.post('/auth/register', ADMIN);
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.user as { id: string; role: string };
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 120_000, intervalMs = 250): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export async function waitForExecution(c: Client, id: string, statuses: string[], timeoutMs = 150_000) {
  return waitFor(async () => {
    const res = await c.get(`/executions/${id}`);
    return statuses.includes(res.body.status) ? (res.body as Record<string, any>) : null;
  }, timeoutMs);
}
