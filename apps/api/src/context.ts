import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { LocalStorageProvider, S3StorageProvider, type StorageProvider } from '@studio/provider-adapters';
import { type Env, env as loadEnv } from './config/env.js';
import { type EventBus, LocalEventBus, RedisEventBus } from './lib/events.js';
import { logger } from './lib/logger.js';
import { prisma as getPrisma } from './lib/prisma.js';
import { BullDispatcher, type Dispatcher, InlineDispatcher } from './queues/dispatcher.js';
import { Encryptor } from './security/crypto.js';
import { PiperService } from './services/piper.js';

/** Dependency container shared by the API process, workers and tests. */
export interface AppContext {
  env: Env;
  prisma: PrismaClient;
  encryptor: Encryptor;
  storage: StorageProvider;
  events: EventBus;
  dispatcher: Dispatcher;
  /** Absolute directory for temporary per-node working files. */
  workDir: string;
  /** Local Piper text-to-speech (free, offline). */
  piper: PiperService;
}

/** Resolve paths relative to the monorepo root (two levels above apps/api). */
export function repoPath(p: string): string {
  if (path.isAbsolute(p)) return p;
  const root = path.resolve(import.meta.dirname, '..', '..', '..');
  return path.resolve(root, p);
}

export function createStorage(e: Env): StorageProvider {
  if (e.STORAGE_PROVIDER === 's3') {
    return new S3StorageProvider({
      bucket: e.STORAGE_BUCKET,
      region: e.S3_REGION || 'auto',
      ...(e.S3_ENDPOINT ? { endpoint: e.S3_ENDPOINT } : {}),
      accessKeyId: e.S3_ACCESS_KEY_ID,
      secretAccessKey: e.S3_SECRET_ACCESS_KEY,
    });
  }
  return new LocalStorageProvider(repoPath(e.STORAGE_LOCAL_ROOT));
}

export function createPiperService(e: Env): PiperService {
  const home = repoPath(e.PIPER_HOME);
  return new PiperService({
    enabled: e.PIPER_ENABLED,
    home,
    modelsDir: e.PIPER_MODELS_DIR ? repoPath(e.PIPER_MODELS_DIR) : path.join(home, 'models'),
    executable: e.PIPER_EXECUTABLE ? repoPath(e.PIPER_EXECUTABLE) : '',
    defaultVoice: e.PIPER_DEFAULT_VOICE,
    timeoutMs: e.PIPER_TIMEOUT_MS,
    maxConcurrent: e.PIPER_MAX_CONCURRENT_JOBS,
    maxChars: e.PIPER_MAX_CHARS,
  });
}

let current: AppContext | undefined;

export function createContext(overrides: Partial<AppContext> = {}): AppContext {
  const e = overrides.env ?? loadEnv();
  const inline = e.QUEUE_DRIVER === 'inline';
  const ctx: AppContext = {
    env: e,
    prisma: overrides.prisma ?? getPrisma(),
    encryptor: overrides.encryptor ?? new Encryptor(e.ENCRYPTION_KEY),
    storage: overrides.storage ?? createStorage(e),
    events: overrides.events ?? (inline ? new LocalEventBus() : new RedisEventBus(e.REDIS_URL)),
    dispatcher: overrides.dispatcher ?? (inline ? new InlineDispatcher() : new BullDispatcher(e.REDIS_URL)),
    workDir: overrides.workDir ?? repoPath(e.WORK_DIR),
    piper: overrides.piper ?? createPiperService(e),
  };
  current = ctx;
  logger.debug({ queue: e.QUEUE_DRIVER, storage: ctx.storage.name }, 'context created');
  return ctx;
}

export function appContext(): AppContext {
  if (!current) throw new Error('App context not initialised');
  return current;
}
