import { hostname } from 'node:os';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { NODE_QUEUES, type NodeQueue } from '@studio/node-registry';
import { RECOVERY_INTERVAL_MS, cleanupWorkDir, createRuntime } from './bootstrap.js';
import { env } from './config/env.js';
import { createContext } from './context.js';
import { logger } from './lib/logger.js';
import { disconnectPrisma } from './lib/prisma.js';
import { BullDispatcher, type JobPayload, QUEUE_NAMES, redisConnection } from './queues/dispatcher.js';
import { createProcessor } from './queues/processor.js';
import { slotFromJob, syncAllSchedules } from './scheduler/scheduler.js';

/**
 * Background worker process. Runs one BullMQ Worker per queue so rendering
 * and uploads can be scaled separately (WORKERS_QUEUES=render,upload to run a
 * dedicated render/upload worker). Executes completely independently of the browser.
 */
async function main() {
  const e = env();
  if (e.QUEUE_DRIVER !== 'bullmq') {
    logger.error('The worker process requires QUEUE_DRIVER=bullmq. With QUEUE_DRIVER=inline the API runs jobs itself.');
    process.exit(1);
  }
  const app = createContext();
  if (!(app.dispatcher instanceof BullDispatcher)) throw new Error('unexpected dispatcher');
  const runtime = createRuntime(app);
  const processor = createProcessor(app, runtime);
  const selected = (process.env.WORKER_QUEUES ?? NODE_QUEUES.join(','))
    .split(',')
    .map((q) => q.trim())
    .filter((q): q is NodeQueue => (NODE_QUEUES as readonly string[]).includes(q));

  const workers = selected.map((queue) => {
    const concurrency =
      queue === 'render' ? e.RENDER_CONCURRENCY : queue === 'workflow' ? Math.max(4, e.WORKER_CONCURRENCY) : e.WORKER_CONCURRENCY;
    const w = new Worker<JobPayload>(
      QUEUE_NAMES[queue],
      async (job) => {
        const slot = job.name === 'scheduled-run' ? slotFromJob(job.id, job.timestamp + (job.opts.delay ?? 0)) : undefined;
        await processor(queue, job.data, slot ? { slot } : {});
      },
      {
        connection: redisConnection(e.REDIS_URL),
        concurrency,
        // Long renders/uploads: the lock is renewed automatically while the process is alive;
        // if a worker dies, the job is detected as stalled and re-run (engine claims make that safe).
        lockDuration: 60_000,
        maxStalledCount: 2,
      },
    );
    w.on('failed', (job, err) => logger.error({ queue, jobId: job?.id, err: err.message }, 'job failed'));
    w.on('error', (err) => logger.error({ queue, err: err.message }, 'worker error'));
    logger.info({ queue, concurrency }, 'worker started');
    return w;
  });

  // Heartbeat (shown by /api/system/health) and a distributed lock so only one
  // worker runs the recovery sweep at a time.
  const redis = new Redis(e.REDIS_URL, { maxRetriesPerRequest: 2 });
  const workerKey = `studio:worker:${hostname()}:${process.pid}`;
  const heartbeat = async () => {
    await redis.set(workerKey, JSON.stringify({ queues: selected, at: new Date().toISOString() }), 'EX', 60).catch(() => undefined);
  };
  const recover = async () => {
    const got = await redis.set('studio:lock:recovery', workerKey, 'PX', RECOVERY_INTERVAL_MS - 5_000, 'NX').catch(() => null);
    if (got !== 'OK') return;
    const r = await runtime.recover();
    if (r.requeued || r.timedOut || r.cancelled) logger.info(r, 'recovery sweep');
    await cleanupWorkDir(app);
  };
  await heartbeat();
  if (selected.includes('workflow')) {
    const synced = await syncAllSchedules(app);
    logger.info({ synced }, 'schedules synced');
  }
  await recover().catch((err: unknown) => logger.error({ err }, 'recovery failed'));
  const hb = setInterval(() => void heartbeat(), 20_000);
  const rec = setInterval(() => void recover().catch((err: unknown) => logger.error({ err }, 'recovery failed')), RECOVERY_INTERVAL_MS);

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'worker shutting down — waiting for active jobs (max 60s)');
    clearInterval(hb);
    clearInterval(rec);
    const force = setTimeout(() => {
      logger.warn('forcing worker exit; interrupted jobs will be recovered as stalled');
      process.exit(1);
    }, 60_000);
    force.unref();
    await Promise.allSettled(workers.map((w) => w.close()));
    await redis.del(workerKey).catch(() => undefined);
    redis.disconnect();
    await app.dispatcher.close();
    await app.events.close();
    await disconnectPrisma();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
