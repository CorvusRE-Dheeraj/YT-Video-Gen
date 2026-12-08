import { Queue } from 'bullmq';
import type { NodeQueue } from '@studio/node-registry';
import { logger } from '../lib/logger.js';

/**
 * Queue names. Each node type declares the queue it runs on so AI calls,
 * clip generation, rendering and uploads can be scaled independently.
 */
export const QUEUE_NAMES: Record<NodeQueue, string> = {
  workflow: 'studio-workflow',
  ai: 'studio-ai',
  video: 'studio-video',
  render: 'studio-render',
  upload: 'studio-upload',
};

export type JobPayload =
  | { kind: 'start'; executionId: string }
  | { kind: 'node'; executionId: string; nodeId: string; attempt: number }
  | { kind: 'scheduled-run'; workflowId: string; slot?: string }
  | {
      kind: 'publish-video';
      videoId: string;
      userId: string;
      credentialId: string | null;
      privacyStatus: 'private' | 'unlisted' | 'public';
    };

export interface Dispatcher {
  enqueue(queue: NodeQueue, payload: JobPayload, opts?: { delayMs?: number; jobId?: string }): Promise<void>;
  close(): Promise<void>;
}

/** Converts the redis:// URL into the connection object BullMQ expects. */
export function redisConnection(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.pathname && u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

/** BullMQ job ids may not contain ":"; sanitise. */
export function jobIdFor(payload: JobPayload): string {
  switch (payload.kind) {
    case 'start':
      return `start-${payload.executionId}`;
    case 'node':
      return `node-${payload.executionId}-${payload.nodeId}-${payload.attempt}`;
    case 'scheduled-run':
      return `sched-${payload.workflowId}-${payload.slot ?? Date.now()}`;
    case 'publish-video':
      return `publish-${payload.videoId}-${Date.now()}`;
  }
}

export class BullDispatcher implements Dispatcher {
  private readonly queues = new Map<NodeQueue, Queue>();

  constructor(private readonly redisUrl: string) {}

  queue(name: NodeQueue): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(QUEUE_NAMES[name], {
        connection: redisConnection(this.redisUrl),
        defaultJobOptions: {
          // Retries are decided by the engine (it knows transient vs permanent errors),
          // so BullMQ itself only re-runs jobs that stalled because a worker died.
          attempts: 1,
          removeOnComplete: { age: 24 * 3600, count: 5000 },
          removeOnFail: { age: 7 * 24 * 3600 },
        },
      });
      q.on('error', (err) => logger.warn({ err: err.message, queue: name }, 'queue error'));
      this.queues.set(name, q);
    }
    return q;
  }

  async enqueue(queue: NodeQueue, payload: JobPayload, opts: { delayMs?: number; jobId?: string } = {}): Promise<void> {
    await this.queue(queue).add(payload.kind, payload, {
      jobId: opts.jobId ?? jobIdFor(payload),
      ...(opts.delayMs ? { delay: opts.delayMs } : {}),
    });
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.queues.values()].map((q) => q.close()));
  }
}

/**
 * In-process dispatcher for tests and single-process development without Redis.
 * Jobs run asynchronously on the event loop. Not durable — on restart the
 * recovery sweep re-derives pending work from the database.
 */
export class InlineDispatcher implements Dispatcher {
  private handler: ((queue: NodeQueue, payload: JobPayload) => Promise<void>) | undefined;
  private readonly seen = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private pending = 0;
  private idleResolvers: (() => void)[] = [];
  private closed = false;

  setHandler(handler: (queue: NodeQueue, payload: JobPayload) => Promise<void>): void {
    this.handler = handler;
  }

  async enqueue(queue: NodeQueue, payload: JobPayload, opts: { delayMs?: number; jobId?: string } = {}): Promise<void> {
    if (this.closed) return;
    const id = opts.jobId ?? jobIdFor(payload);
    if (this.seen.has(id)) return; // de-duplicate like BullMQ job ids
    this.seen.add(id);
    this.pending++;
    const run = () => {
      const h = this.handler;
      const done = () => {
        this.pending--;
        if (this.pending === 0) for (const r of this.idleResolvers.splice(0)) r();
      };
      if (!h || this.closed) return done();
      h(queue, payload)
        .catch((err: unknown) => logger.error({ err }, 'inline job failed'))
        .finally(done);
    };
    const t = setTimeout(() => {
      this.timers.delete(t);
      run();
    }, opts.delayMs ?? 0);
    this.timers.add(t);
  }

  /** Resolves when no jobs are queued or running (tests). */
  idle(): Promise<void> {
    if (this.pending === 0) return Promise.resolve();
    return new Promise((r) => this.idleResolvers.push(r));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
