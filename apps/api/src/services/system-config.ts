import { type Budget, type Pricing, budgetSchema, pricingSchema } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { json } from '../lib/prisma.js';

/**
 * Runtime configuration persisted in SystemConfig so it can be changed from the
 * UI without redeploying: demo/real mode, pricing estimates and budgets.
 */

export const modeSchema = z.object({
  demoMode: z.boolean(),
  /** Demo-only: probability (0-1) of simulated transient Gemini failures, for retry testing. */
  demoFailureRate: z.number().min(0).max(1).default(0),
});
export type ModeConfig = z.infer<typeof modeSchema>;

/**
 * Provider usage policy. Pixabay's API documentation says the API "is made for real
 * human requests; do not send lots of automated queries", so Pixabay runs only in
 * executions a person starts (manual runs and retries) unless an admin records that
 * Pixabay granted permission for automated use.
 */
export const providerPolicySchema = z
  .object({
    pixabayAutomatedUse: z.boolean().default(false),
    /** Where the permission is documented (e.g. date and sender of Pixabay's approval email). */
    pixabayPermissionReference: z.string().trim().max(300).default(''),
  })
  .refine((p) => !p.pixabayAutomatedUse || p.pixabayPermissionReference.length >= 3, {
    message: 'Enter where Pixabay granted permission before enabling automated use',
    path: ['pixabayPermissionReference'],
  });
export type ProviderPolicy = z.infer<typeof providerPolicySchema>;

/** Result of the last explicit Piper test (installation check or real local synthesis). */
export const piperTestStatusSchema = z.object({
  at: z.string(),
  ok: z.boolean(),
  kind: z.enum(['installation', 'voice', 'preview']),
  voiceId: z.string().max(80).nullable(),
  message: z.string().max(500),
  durationSeconds: z.number().nullable(),
  /** Real audio was synthesised and validated with FFprobe. */
  synthesized: z.boolean(),
});
export type PiperTestStatus = z.infer<typeof piperTestStatusSchema>;

const KEYS = { mode: 'mode', pricing: 'pricing', budget: 'budget', providerPolicy: 'providerPolicy', piperTest: 'piperTest' } as const;

const cache = new Map<string, { value: unknown; at: number }>();
const TTL_MS = 5_000;

async function read<T>(ctx: AppContext, key: string, schema: z.ZodType<T>, fallback: () => T): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;
  const row = await ctx.prisma.systemConfig.findUnique({ where: { key } });
  const parsed = row ? schema.safeParse(row.value) : null;
  const value = parsed?.success ? parsed.data : fallback();
  cache.set(key, { value, at: Date.now() });
  return value;
}

async function write<T>(ctx: AppContext, key: string, value: T, userId?: string): Promise<T> {
  await ctx.prisma.systemConfig.upsert({
    where: { key },
    create: { key, value: json(value), ...(userId ? { updatedById: userId } : {}) },
    update: { value: json(value), ...(userId ? { updatedById: userId } : {}) },
  });
  cache.delete(key);
  return value;
}

export function clearConfigCache(): void {
  cache.clear();
}

export function getMode(ctx: AppContext): Promise<ModeConfig> {
  return read(ctx, KEYS.mode, modeSchema, () => ({ demoMode: ctx.env.DEMO_MODE, demoFailureRate: 0 }));
}

export function setMode(ctx: AppContext, value: ModeConfig, userId?: string): Promise<ModeConfig> {
  return write(ctx, KEYS.mode, modeSchema.parse(value), userId);
}

export function getPricing(ctx: AppContext): Promise<Pricing> {
  return read(ctx, KEYS.pricing, pricingSchema, () => pricingSchema.parse({}));
}

export function setPricing(ctx: AppContext, value: Pricing, userId?: string): Promise<Pricing> {
  return write(ctx, KEYS.pricing, pricingSchema.parse(value), userId);
}

export function getBudget(ctx: AppContext): Promise<Budget> {
  return read(ctx, KEYS.budget, budgetSchema, () => budgetSchema.parse({}));
}

export function setBudget(ctx: AppContext, value: Budget, userId?: string): Promise<Budget> {
  return write(ctx, KEYS.budget, budgetSchema.parse(value), userId);
}

export function getProviderPolicy(ctx: AppContext): Promise<ProviderPolicy> {
  return read(ctx, KEYS.providerPolicy, providerPolicySchema, () => providerPolicySchema.parse({}));
}

/** Last explicit Piper tests: `voice` = last synthesis test (success or failure), `installation` = last runtime check. */
const piperTestsSchema = z.object({
  voice: piperTestStatusSchema.nullable().default(null),
  installation: piperTestStatusSchema.nullable().default(null),
});
export type PiperTests = z.infer<typeof piperTestsSchema>;

export function getPiperTests(ctx: AppContext): Promise<PiperTests> {
  return read(ctx, KEYS.piperTest, piperTestsSchema, () => ({ voice: null, installation: null }));
}

export async function recordPiperTest(ctx: AppContext, status: PiperTestStatus, userId?: string): Promise<void> {
  const current = await getPiperTests(ctx);
  const slot = status.kind === 'installation' ? 'installation' : 'voice';
  await write(ctx, KEYS.piperTest, { ...current, [slot]: status }, userId);
}

export function setProviderPolicy(ctx: AppContext, value: ProviderPolicy, userId?: string): Promise<ProviderPolicy> {
  return write(ctx, KEYS.providerPolicy, providerPolicySchema.parse(value), userId);
}
