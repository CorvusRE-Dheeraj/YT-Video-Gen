import { z } from 'zod';

/**
 * Pricing values are ADMIN-CONFIGURED estimates. Nothing here is fetched from a
 * provider and no current price is hard-coded: the seed ships zeros (or clearly
 * labelled example values in demo mode) and the UI shows when pricing has not
 * been verified. Estimated cost is never actual provider billing.
 */
export const pricingSchema = z.object({
  currency: z.string().length(3).default('USD'),
  /** ISO date the admin last verified these values against official pricing pages. */
  lastVerifiedAt: z.string().nullable().default(null),
  sourceNote: z.string().max(500).default(''),
  geminiInputPer1MTokens: z.number().nonnegative().default(0),
  geminiOutputPer1MTokens: z.number().nonnegative().default(0),
  videoGenerationPerSecond: z.number().nonnegative().default(0),
  ttsPer1MCharacters: z.number().nonnegative().default(0),
  stockMediaPerRequest: z.number().nonnegative().default(0),
  storagePerGbMonth: z.number().nonnegative().default(0),
});
export type Pricing = z.infer<typeof pricingSchema>;

export const budgetSchema = z.object({
  maxCostPerExecution: z.number().nonnegative().nullable().default(null),
  dailyBudget: z.number().nonnegative().nullable().default(null),
  monthlyBudget: z.number().nonnegative().nullable().default(null),
  maxVideoDurationSeconds: z.number().int().min(5).max(3600).default(180),
  maxVideosPerDay: z.number().int().min(0).max(1000).nullable().default(null),
});
export type Budget = z.infer<typeof budgetSchema>;

const round = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

export function estimateGeminiCost(p: Pricing, inputTokens: number, outputTokens: number): number {
  return round((inputTokens / 1_000_000) * p.geminiInputPer1MTokens + (outputTokens / 1_000_000) * p.geminiOutputPer1MTokens);
}

export function estimateVideoGenerationCost(p: Pricing, generatedSeconds: number): number {
  return round(generatedSeconds * p.videoGenerationPerSecond);
}

export function estimateTtsCost(p: Pricing, characters: number): number {
  return round((characters / 1_000_000) * p.ttsPer1MCharacters);
}

export function estimateStorageCost(p: Pricing, bytes: number, months = 1): number {
  return round((bytes / 1024 ** 3) * p.storagePerGbMonth * months);
}

export interface BudgetCheckInput {
  budget: Budget;
  /** Additional estimated cost of the operation about to be started. */
  estimatedCost: number;
  spentThisExecution: number;
  spentToday: number;
  spentThisMonth: number;
  /** Optional workflow-level ceiling, the lower of the two limits applies. */
  workflowMaxCostPerExecution?: number | null;
}

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
}

/** Decide whether a paid operation may start. Limits are inclusive: reaching the limit exactly is allowed. */
export function checkBudget(input: BudgetCheckInput): BudgetCheckResult {
  const { budget, estimatedCost } = input;
  const perExecLimits = [budget.maxCostPerExecution, input.workflowMaxCostPerExecution].filter((v): v is number => typeof v === 'number');
  const perExec = perExecLimits.length ? Math.min(...perExecLimits) : null;
  const eps = 1e-9;
  if (perExec !== null && input.spentThisExecution + estimatedCost > perExec + eps) {
    return {
      allowed: false,
      reason: `Estimated execution cost ${fmt(input.spentThisExecution + estimatedCost)} would exceed the per-execution limit ${fmt(perExec)}`,
    };
  }
  if (budget.dailyBudget !== null && input.spentToday + estimatedCost > budget.dailyBudget + eps) {
    return {
      allowed: false,
      reason: `Daily budget ${fmt(budget.dailyBudget)} would be exceeded (spent today ${fmt(input.spentToday)})`,
    };
  }
  if (budget.monthlyBudget !== null && input.spentThisMonth + estimatedCost > budget.monthlyBudget + eps) {
    return {
      allowed: false,
      reason: `Monthly budget ${fmt(budget.monthlyBudget)} would be exceeded (spent this month ${fmt(input.spentThisMonth)})`,
    };
  }
  return { allowed: true };
}

function fmt(n: number): string {
  return `$${n.toFixed(4)}`;
}
