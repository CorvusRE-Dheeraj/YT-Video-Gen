import type { ResponseCache } from '@studio/provider-adapters';
import type { AppContext } from '../context.js';
import { json } from '../lib/prisma.js';

/**
 * Database-backed response cache for provider search APIs (Pixabay requires 24-hour
 * caching). Shared by the API and worker processes and kept across restarts.
 * Entries hold public search results only; keys are hashes without credentials.
 */

const CLEANUP_INTERVAL_MS = 60 * 60_000;
let lastCleanup = 0;

/**
 * All still-valid cached answers of one provider (newest first, bounded). Used as an offline
 * pool when the provider is busy: results that were fetched (within the cache lifetime)
 * for earlier searches may still fit a scene, so no new request is needed.
 */
export async function cachedProviderResponses(app: AppContext, provider: string, limit = 200): Promise<unknown[]> {
  const rows = await app.prisma.providerResponseCache.findMany({
    where: { provider, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: { response: true },
  });
  return rows.map((r) => r.response);
}

export function databaseResponseCache(app: AppContext, provider: string): ResponseCache {
  return {
    async get(key) {
      const row = await app.prisma.providerResponseCache.findUnique({ where: { provider_cacheKey: { provider, cacheKey: key } } });
      if (!row || row.expiresAt.getTime() <= Date.now()) return null;
      return row.response;
    },
    async set(key, value, ttlMs) {
      const expiresAt = new Date(Date.now() + ttlMs);
      await app.prisma.providerResponseCache.upsert({
        where: { provider_cacheKey: { provider, cacheKey: key } },
        create: { provider, cacheKey: key, response: json(value), expiresAt },
        update: { response: json(value), expiresAt, createdAt: new Date() },
      });
      if (Date.now() - lastCleanup > CLEANUP_INTERVAL_MS) {
        lastCleanup = Date.now();
        await app.prisma.providerResponseCache.deleteMany({ where: { expiresAt: { lt: new Date() } } });
      }
    },
  };
}
