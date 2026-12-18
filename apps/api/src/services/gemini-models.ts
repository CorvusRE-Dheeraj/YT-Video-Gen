import { createHash } from 'node:crypto';
import { GEMINI_FREE_TIER_MODELS, GEMINI_MODEL_OPTIONS, isGeminiFreeTierModel } from '@studio/node-registry';
import type { GeminiModelInfo } from '@studio/provider-adapters';
import type { AppContext } from '../context.js';
import { json } from '../lib/prisma.js';

/**
 * Gemini model discovery: which text models the user's API key can call (models.list), cached per
 * credential in ProviderResponseCache for 24 hours so scheduled runs do not list models every time.
 * The cache key is a hash of the credential id (never the API key). Listing models consumes no tokens.
 */

const CACHE_PROVIDER = 'gemini-models';
export const GEMINI_MODELS_TTL_MS = 24 * 3600_000;

export interface GeminiModelEntry extends GeminiModelInfo {
  /** Listed on the official pricing page as free of charge on the free tier (verified 2026-12-16). */
  freeTier: boolean;
  /** One of the documented options in the node's model list. */
  documented: boolean;
}

export interface GeminiModelDiscovery {
  models: GeminiModelEntry[];
  fetchedAt: string;
  /** True when the answer came from the 24-hour cache. */
  cached: boolean;
}

interface CachedDiscovery {
  models: GeminiModelInfo[];
  fetchedAt: string;
}

const cacheKey = (credentialId: string) => createHash('sha256').update(`gemini-models:${credentialId}`).digest('hex');
const DOCUMENTED = new Set(GEMINI_MODEL_OPTIONS.map((o) => o.value));

function decorate(models: GeminiModelInfo[]): GeminiModelEntry[] {
  return models
    .map((m) => ({ ...m, freeTier: isGeminiFreeTierModel(m.id), documented: DOCUMENTED.has(m.id) }))
    .sort((a, b) => Number(b.freeTier) - Number(a.freeTier) || a.id.localeCompare(b.id));
}

/** The cached discovery for a credential, or null (no external request). */
export async function cachedGeminiModels(app: AppContext, credentialId: string): Promise<GeminiModelDiscovery | null> {
  const row = await app.prisma.providerResponseCache.findUnique({
    where: { provider_cacheKey: { provider: CACHE_PROVIDER, cacheKey: cacheKey(credentialId) } },
  });
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  const value = row.response as unknown as CachedDiscovery;
  if (!Array.isArray(value?.models)) return null;
  return { models: decorate(value.models), fetchedAt: value.fetchedAt, cached: true };
}

/** List the models for a credential (cached for 24 h unless `refresh`). `list` performs the models.list call. */
export async function discoverGeminiModels(
  app: AppContext,
  credentialId: string,
  list: () => Promise<GeminiModelInfo[]>,
  opts: { refresh?: boolean } = {},
): Promise<GeminiModelDiscovery> {
  if (!opts.refresh) {
    const hit = await cachedGeminiModels(app, credentialId);
    if (hit) return hit;
  }
  const models = await list();
  const value: CachedDiscovery = { models, fetchedAt: new Date().toISOString() };
  const key = cacheKey(credentialId);
  const expiresAt = new Date(Date.now() + GEMINI_MODELS_TTL_MS);
  await app.prisma.providerResponseCache.upsert({
    where: { provider_cacheKey: { provider: CACHE_PROVIDER, cacheKey: key } },
    create: { provider: CACHE_PROVIDER, cacheKey: key, response: json(value), expiresAt },
    update: { response: json(value), expiresAt, createdAt: new Date() },
  });
  return { models: decorate(models), fetchedAt: value.fetchedAt, cached: false };
}

export { GEMINI_FREE_TIER_MODELS };
