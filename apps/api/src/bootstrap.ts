import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AppContext } from './context.js';
import { NODE_HANDLERS, assertHandlersComplete } from './engine/handlers/index.js';
import { ExecutionRuntime } from './engine/runtime.js';
import { logger } from './lib/logger.js';
import { InlineDispatcher } from './queues/dispatcher.js';
import { createProcessor } from './queues/processor.js';
import { startDbPollingScheduler, syncAllSchedules } from './scheduler/scheduler.js';

/** How often the recovery sweep runs (inline driver and BullMQ workers). */
export const RECOVERY_INTERVAL_MS = 60_000;

export function createRuntime(app: AppContext): ExecutionRuntime {
  assertHandlersComplete();
  return new ExecutionRuntime(app, NODE_HANDLERS);
}

/** Remove per-node work directories older than `maxAgeMs` (abandoned by crashed workers). */
export async function cleanupWorkDir(app: AppContext, maxAgeMs = 6 * 3600_000): Promise<number> {
  await mkdir(app.workDir, { recursive: true });
  let removed = 0;
  for (const entry of await readdir(app.workDir)) {
    const full = path.join(app.workDir, entry);
    try {
      const s = await stat(full);
      if (Date.now() - s.mtimeMs > maxAgeMs) {
        await rm(full, { recursive: true, force: true });
        removed++;
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}

/**
 * Inline mode: the API process also executes jobs and runs the DB-polling
 * scheduler. Intended for local development and tests without Redis.
 */
export async function startInlineWorker(app: AppContext, runtime: ExecutionRuntime): Promise<() => Promise<void>> {
  if (!(app.dispatcher instanceof InlineDispatcher)) throw new Error('startInlineWorker requires the inline dispatcher');
  const processor = createProcessor(app, runtime);
  app.dispatcher.setHandler((queue, payload) => processor(queue, payload));
  await syncAllSchedules(app);
  const stopScheduler = startDbPollingScheduler(app, runtime);
  // Every minute: nodes whose worker died (heartbeat older than STALE_NODE_MS) are resumed or, if cancelled, closed.
  const sweep = () =>
    runtime
      .recover()
      .then((r) => (r.requeued || r.timedOut || r.cancelled) && logger.info(r, 'recovered interrupted executions'))
      .catch((err: unknown) => logger.error({ err }, 'recovery failed'));
  const recoveryTimer = setInterval(() => void sweep(), RECOVERY_INTERVAL_MS);
  void sweep();
  void cleanupWorkDir(app);
  logger.warn('QUEUE_DRIVER=inline: jobs run inside the API process (development only)');
  return async () => {
    stopScheduler();
    clearInterval(recoveryTimer);
    await app.dispatcher.close();
  };
}
