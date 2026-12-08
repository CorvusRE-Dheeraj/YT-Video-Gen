import { StudioError, checkBudget } from '@studio/shared';
import type { AppContext } from '../context.js';
import { getBudget } from './system-config.js';

export interface UsageRecord {
  executionId?: string | null;
  nodeId?: string | null;
  provider: string;
  operation: string;
  inputTokens?: number;
  outputTokens?: number;
  characters?: number;
  generatedSeconds?: number;
  requests?: number;
  estimatedCost: number;
  currency?: string;
  isDemo: boolean;
}

export async function recordUsage(ctx: AppContext, u: UsageRecord): Promise<void> {
  await ctx.prisma.apiUsage.create({
    data: {
      executionId: u.executionId ?? null,
      nodeId: u.nodeId ?? null,
      provider: u.provider,
      operation: u.operation,
      inputTokens: u.inputTokens ?? null,
      outputTokens: u.outputTokens ?? null,
      characters: u.characters ?? null,
      generatedSeconds: u.generatedSeconds ?? null,
      requests: u.requests ?? 1,
      estimatedCost: u.estimatedCost,
      currency: u.currency ?? 'USD',
      isDemo: u.isDemo,
    },
  });
  if (u.executionId && u.estimatedCost > 0) {
    await ctx.prisma.execution.update({
      where: { id: u.executionId },
      data: { estimatedCost: { increment: u.estimatedCost } },
    });
  }
}

function startOfUtcDay(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function startOfUtcMonth(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

async function sumCost(ctx: AppContext, where: { createdAt?: { gte: Date }; executionId?: string }): Promise<number> {
  const agg = await ctx.prisma.apiUsage.aggregate({ _sum: { estimatedCost: true }, where: { ...where, isDemo: false } });
  return agg._sum.estimatedCost ?? 0;
}

/**
 * Throw a `budget` error if starting a paid operation of `estimatedCost` would
 * exceed any configured limit. Budgets count real (non-demo) usage only.
 */
export async function assertWithinBudget(
  ctx: AppContext,
  executionId: string,
  estimatedCost: number,
  workflowMaxCostPerExecution?: number | null,
): Promise<void> {
  const budget = await getBudget(ctx);
  const [spentThisExecution, spentToday, spentThisMonth] = await Promise.all([
    sumCost(ctx, { executionId }),
    sumCost(ctx, { createdAt: { gte: startOfUtcDay() } }),
    sumCost(ctx, { createdAt: { gte: startOfUtcMonth() } }),
  ]);
  const result = checkBudget({
    budget,
    estimatedCost,
    spentThisExecution,
    spentToday,
    spentThisMonth,
    workflowMaxCostPerExecution: workflowMaxCostPerExecution ?? null,
  });
  if (!result.allowed) throw new StudioError('budget', result.reason ?? 'Budget exceeded');
}

/** Count real videos generated today (UTC) for the maxVideosPerDay limit. */
export async function videosGeneratedToday(ctx: AppContext): Promise<number> {
  return ctx.prisma.generatedVideo.count({ where: { createdAt: { gte: startOfUtcDay() }, isDemo: false } });
}

export { startOfUtcDay, startOfUtcMonth };
