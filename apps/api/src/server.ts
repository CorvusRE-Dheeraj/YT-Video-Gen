import { createApp } from './app.js';
import { createRuntime, startInlineWorker } from './bootstrap.js';
import { env } from './config/env.js';
import { createContext } from './context.js';
import { logger } from './lib/logger.js';
import { disconnectPrisma } from './lib/prisma.js';
import { InlineDispatcher } from './queues/dispatcher.js';
import { syncAllSchedules } from './scheduler/scheduler.js';

async function main() {
  const e = env();
  const app = createContext();
  const runtime = createRuntime(app);
  let stopInline: (() => Promise<void>) | undefined;
  if (app.dispatcher instanceof InlineDispatcher) {
    stopInline = await startInlineWorker(app, runtime);
  } else {
    // Make sure every active workflow has its queue scheduler (idempotent).
    await syncAllSchedules(app).catch((err: unknown) => logger.error({ err }, 'schedule sync failed — is Redis running?'));
  }
  const server = createApp(app, runtime).listen(e.PORT, () => {
    logger.info(`API listening on http://localhost:${e.PORT} (docs: /api/docs, queue: ${e.QUEUE_DRIVER})`);
  });
  server.requestTimeout = 0; // SSE + large uploads
  server.headersTimeout = 65_000;

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down API');
    server.close();
    setTimeout(() => process.exit(1), 15_000).unref();
    await stopInline?.();
    await app.dispatcher.close();
    await app.events.close();
    await disconnectPrisma();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'API failed to start');
  process.exit(1);
});
