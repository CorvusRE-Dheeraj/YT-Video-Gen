import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';
import { EXECUTION_CHANNEL_PREFIX, GLOBAL_CHANNEL, type GlobalEvent } from '@studio/shared';
import { logger } from './logger.js';

/**
 * Real-time event fan-out. Workers publish execution events; API processes
 * stream them to browsers over SSE. Redis pub/sub is used in multi-process
 * deployments; an in-process emitter is used with the inline queue driver.
 */
export interface EventBus {
  publish(event: GlobalEvent): Promise<void>;
  subscribe(channel: string, handler: (event: GlobalEvent) => void): () => void;
  close(): Promise<void>;
}

export function channelsFor(event: GlobalEvent): string[] {
  const channels = [GLOBAL_CHANNEL];
  if ('executionId' in event && event.executionId) channels.push(EXECUTION_CHANNEL_PREFIX + event.executionId);
  return channels;
}

export class LocalEventBus implements EventBus {
  private readonly emitter = new EventEmitter().setMaxListeners(0);

  async publish(event: GlobalEvent): Promise<void> {
    for (const c of channelsFor(event)) this.emitter.emit(c, event);
  }

  subscribe(channel: string, handler: (event: GlobalEvent) => void): () => void {
    this.emitter.on(channel, handler);
    return () => this.emitter.off(channel, handler);
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export class RedisEventBus implements EventBus {
  private readonly pub: Redis;
  private sub: Redis | undefined;
  private readonly local = new EventEmitter().setMaxListeners(0);
  private readonly counts = new Map<string, number>();

  constructor(private readonly url: string) {
    this.pub = new Redis(url, { maxRetriesPerRequest: 2, lazyConnect: false });
    this.pub.on('error', (err) => logger.warn({ err: err.message }, 'Redis publisher error'));
  }

  private ensureSub(): Redis {
    if (!this.sub) {
      this.sub = new Redis(this.url, { maxRetriesPerRequest: null });
      this.sub.on('error', (err) => logger.warn({ err: err.message }, 'Redis subscriber error'));
      this.sub.on('message', (channel: string, message: string) => {
        try {
          this.local.emit(channel, JSON.parse(message) as GlobalEvent);
        } catch {
          /* ignore malformed messages */
        }
      });
    }
    return this.sub;
  }

  async publish(event: GlobalEvent): Promise<void> {
    const payload = JSON.stringify(event);
    await Promise.all(channelsFor(event).map((c) => this.pub.publish(c, payload).catch(() => 0)));
  }

  subscribe(channel: string, handler: (event: GlobalEvent) => void): () => void {
    const sub = this.ensureSub();
    const n = this.counts.get(channel) ?? 0;
    if (n === 0) void sub.subscribe(channel).catch((err: Error) => logger.warn({ err: err.message }, 'subscribe failed'));
    this.counts.set(channel, n + 1);
    this.local.on(channel, handler);
    return () => {
      this.local.off(channel, handler);
      const left = (this.counts.get(channel) ?? 1) - 1;
      this.counts.set(channel, left);
      if (left <= 0) {
        this.counts.delete(channel);
        void sub.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  async close(): Promise<void> {
    this.local.removeAllListeners();
    await Promise.allSettled([this.pub.quit(), this.sub?.quit()]);
  }
}
