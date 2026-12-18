import { type GeminiRetrySettings, geminiRetrySchedule, isGeminiFreeTierModel } from '@studio/node-registry';
import { DemoContentProvider, GeminiContentProvider, type ContentProvider, type ContentResult } from '@studio/provider-adapters';
import { StudioError, estimateGeminiCost, redactString, toStudioError, type VideoContent } from '@studio/shared';
import { z } from 'zod';
import { discoverGeminiModels } from '../../services/gemini-models.js';
import { markTopicUsed, type PromptBriefConfig, type ResolvedPrompt, resolvePrompt } from '../../services/prompts.js';
import { success, type NodeHandler } from '../types.js';

export const promptHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as PromptBriefConfig;
  const runVars = (ctx.input.trigger as { variables?: Record<string, string> } | undefined)?.variables ?? {};
  const resolved = await resolvePrompt(ctx.app, ctx.ownerId, cfg, {
    timezone: ctx.settings.timezone,
    runVariables: runVars,
    maxDurationSeconds: ctx.budget.maxVideoDurationSeconds,
  });
  if (resolved.topicId) await markTopicUsed(ctx.app, resolved.topicId);
  await ctx.log('info', `Topic: "${resolved.topic}"${resolved.topicId ? ` (rotation: ${cfg.topicRotation})` : ''}`);
  return success({ prompt: resolved });
};

const promptSchema = z.object({
  text: z.string().min(1),
  topic: z.string(),
  language: z.string(),
  durationSeconds: z.number(),
  aspectRatio: z.enum(['16:9', '9:16', '1:1']),
  brandName: z.string(),
  callToAction: z.string(),
  targetAudience: z.string(),
});

interface GeminiCfg {
  model: string;
  fallbackModels: string[];
  systemInstruction: string;
  temperature: number;
  maxOutputTokens: number;
  timeoutSeconds: number;
  maxRetries: number;
  deferMinutes: number;
  maxWaitMinutes: number;
  maxRequestsPerDay: number | null;
}

/** Test seams: deterministic jitter and a stub for model discovery. Never set in production code. */
export const geminiTestHooks: { random?: () => number } = {};

/** Errors after which another model may still work (the model is busy, limited or not available to this key). */
const TRY_NEXT_MODEL = new Set(['rate_limit', 'network', 'timeout', 'provider', 'not_found', 'permission', 'quota', 'validation']);
/** Errors that mean "temporarily unavailable": the run waits and tries again later. */
const TRANSIENT = new Set(['rate_limit', 'network', 'timeout', 'provider']);

/** Midnight in America/Los_Angeles (Google resets daily Gemini quotas then). */
export function pacificMidnight(now = new Date()): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const elapsed = ((Number(parts.hour) * 60 + Number(parts.minute)) * 60 + Number(parts.second)) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - elapsed);
}

/** ±20 % jitter so many waiting runs do not hit Gemini at the same moment. */
export function jitterDelay(ms: number, random: () => number = Math.random): number {
  return Math.round(ms * (0.8 + 0.4 * random()));
}

/**
 * The wait before the next attempt after failed attempt `attempt` (1-based), or null when the waiting
 * budget is used up. Quick retries are jittered; a provider Retry-After (RetryInfo) is honoured when longer.
 */
export function geminiNextWait(
  cfg: GeminiRetrySettings,
  attempt: number,
  providerRetryAfterMs: number | undefined,
  random: () => number = Math.random,
): { delayMs: number; phase: 'quick_retry' | 'deferred' } | null {
  const { delays, quickRetries } = geminiRetrySchedule(cfg);
  const nominal = delays[attempt - 1];
  if (nominal === undefined) return null;
  const phase = attempt - 1 < quickRetries ? 'quick_retry' : 'deferred';
  const base = phase === 'quick_retry' ? jitterDelay(nominal, random) : nominal;
  return { delayMs: Math.max(base, providerRetryAfterMs ?? 0), phase };
}

const fmtWait = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** Scale scene durations so they add up to the requested total (models are imprecise). */
export function normaliseDurations(content: VideoContent, target: number): VideoContent {
  const sum = content.scenes.reduce((n, s) => n + s.durationSeconds, 0);
  if (sum <= 0 || Math.abs(sum - target) / target < 0.05) return { ...content, durationSeconds: target };
  const factor = target / sum;
  return {
    ...content,
    durationSeconds: target,
    scenes: content.scenes.map((s) => ({ ...s, durationSeconds: Math.max(1, Math.round(s.durationSeconds * factor * 10) / 10) })),
  };
}

export const geminiHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as GeminiCfg;
  const p = promptSchema.safeParse(ctx.input.prompt);
  if (!p.success) throw new StudioError('validation', 'Gemini needs a prompt from an upstream Prompt Input node');
  const prompt = p.data as ResolvedPrompt;

  const primary = cfg.model || ctx.app.env.GEMINI_MODEL;
  let provider: ContentProvider;
  let fallbacks: string[] = [];
  const configuredFallbacks = [...new Set(cfg.fallbackModels ?? [])].filter((m) => m !== primary);
  // Never fall back to a model without verified free-tier access (the config schema rejects them too).
  for (const m of configuredFallbacks.filter((x) => !isGeminiFreeTierModel(x))) {
    await ctx.log('warn', `Skipping fallback model ${m}: it has no verified free-tier access`);
  }
  const freeFallbacks = configuredFallbacks.filter(isGeminiFreeTierModel);
  if (ctx.isDemo) {
    provider = new DemoContentProvider({ failRate: ctx.demoFailureRate });
    fallbacks = freeFallbacks;
    await ctx.log('info', 'DEMO MODE: generating simulated content offline (no Gemini request sent)');
  } else {
    const cred = await ctx.credential<{ apiKey: string }>(['gemini'], true);
    const gemini = new GeminiContentProvider(cred!.data.apiKey);
    provider = gemini;
    fallbacks = freeFallbacks;
    if (freeFallbacks.length) {
      // Only fall back to models this API key can actually use (models.list, cached 24 h per credential).
      try {
        const found = await discoverGeminiModels(ctx.app, cred!.record.id, () => gemini.listModels(ctx.signal));
        const available = new Set(found.models.map((m) => m.id));
        fallbacks = freeFallbacks.filter((m) => available.has(m));
        const missing = freeFallbacks.filter((m) => !available.has(m));
        if (missing.length) await ctx.log('warn', `Fallback model(s) not available to this API key, skipped: ${missing.join(', ')}`);
        if (!available.has(primary))
          await ctx.log('warn', `Primary model ${primary} is not in this API key's model list; trying it anyway`);
      } catch (err) {
        ctx.throwIfCancelled();
        // Listing models failed (often the same outage): keep the verified free-tier fallbacks; a model the key
        // cannot use answers 404 and is skipped.
        await ctx.log(
          'warn',
          `Could not list the Gemini models for this API key (${toStudioError(err).message}); using the configured fallbacks`,
        );
      }
    }
    if (cfg.maxRequestsPerDay !== null && cfg.maxRequestsPerDay !== undefined) {
      const used = await ctx.app.prisma.apiUsage.aggregate({
        where: { provider: 'gemini', isDemo: false, createdAt: { gte: pacificMidnight() } },
        _sum: { requests: true },
      });
      const count = used._sum.requests ?? 0;
      if (count >= cfg.maxRequestsPerDay) {
        throw new StudioError(
          'quota',
          `Daily Gemini request limit reached (${count} of ${cfg.maxRequestsPerDay} since midnight Pacific time). Raise the limit or run again tomorrow.`,
          { code: 'GEMINI_DAILY_LIMIT' },
        );
      }
    }
  }

  const estimatedInput = Math.ceil((cfg.systemInstruction.length + prompt.text.length) / 4);
  await ctx.assertBudget(estimateGeminiCost(ctx.pricing, estimatedInput, cfg.maxOutputTokens));

  const request = {
    model: primary,
    systemInstruction: cfg.systemInstruction,
    prompt: prompt.text,
    temperature: cfg.temperature,
    maxOutputTokens: cfg.maxOutputTokens,
    timeoutMs: cfg.timeoutSeconds * 1000,
    brief: {
      topic: prompt.topic,
      language: prompt.language,
      durationSeconds: prompt.durationSeconds,
      aspectRatio: prompt.aspectRatio,
      brandName: prompt.brandName,
      callToAction: prompt.callToAction,
      targetAudience: prompt.targetAudience,
    },
    signal: ctx.signal,
  };

  /** One request (no in-process retry: waiting happens between attempts, persisted by the runtime). */
  const call = async (model: string, text: string): Promise<ContentResult> => {
    try {
      const r = await provider.generate({ ...request, model, prompt: text });
      await ctx.chargeUsage({
        provider: 'gemini',
        operation: `generateContent (${model})`,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        estimatedCost: estimateGeminiCost(ctx.pricing, r.inputTokens, r.outputTokens),
      });
      return r;
    } catch (err) {
      // Tokens are consumed even when the output is invalid — record them.
      const d = (err as StudioError).details as { inputTokens?: number; outputTokens?: number } | undefined;
      if (d?.inputTokens || d?.outputTokens) {
        await ctx.chargeUsage({
          provider: 'gemini',
          operation: `generateContent (${model}, invalid output)`,
          inputTokens: d.inputTokens ?? 0,
          outputTokens: d.outputTokens ?? 0,
          estimatedCost: estimateGeminiCost(ctx.pricing, d.inputTokens ?? 0, d.outputTokens ?? 0),
        });
      }
      throw err;
    }
  };

  const generateWith = async (model: string): Promise<ContentResult> => {
    try {
      return await call(model, prompt.text);
    } catch (err) {
      // One corrective attempt for malformed structured output.
      if (err instanceof StudioError && err.kind === 'validation' && /schema validation|not valid JSON/.test(err.message)) {
        await ctx.log('warn', `${err.message} — asking the model to correct its output once`);
        return call(
          model,
          `${prompt.text}\n\nYour previous answer was rejected: ${err.message}. Return ONLY valid JSON matching the schema.`,
        );
      }
      throw err;
    }
  };

  // Each attempt: the primary model, then each fallback once. A busy model is not retried in a loop here.
  const models = [primary, ...fallbacks];
  const failures: { model: string; error: StudioError }[] = [];
  const attemptStarted = Date.now();
  // Stay well inside the node's own time limit, so an attempt always ends with a scheduled wait, not a timeout.
  const attemptBudgetMs = ctx.definition.timeoutMs - 60_000;
  let result: ContentResult | null = null;
  let usedModel = primary;
  for (const [i, model] of models.entries()) {
    ctx.throwIfCancelled();
    if (i > 0) {
      if (Date.now() - attemptStarted + request.timeoutMs * 2 > attemptBudgetMs) {
        await ctx.log('warn', `Not trying ${model} in this attempt: the attempt is close to its time limit`);
        break;
      }
      await ctx.assertBudget(estimateGeminiCost(ctx.pricing, estimatedInput, cfg.maxOutputTokens));
      await ctx.log('info', `Trying fallback model ${model} (free tier)`);
      await ctx.setStatusDetail('using_fallback');
    }
    try {
      result = await generateWith(model);
      usedModel = model;
      break;
    } catch (raw) {
      const err = toStudioError(raw);
      if (err.kind === 'cancelled' || ctx.signal.aborted) throw err;
      if (!TRY_NEXT_MODEL.has(err.kind)) throw err; // auth, budget, uncertain …: another model would not help
      failures.push({ model, error: err });
      await ctx.log('warn', `${redactString(err.message)}${i < models.length - 1 ? ' — trying the next model' : ''}`);
    }
  }

  if (!result) {
    const transient = failures.filter((f) => TRANSIENT.has(f.error.kind));
    const summary = failures.map((f) => `${f.model}: ${f.error.httpStatus ? `HTTP ${f.error.httpStatus}` : f.error.kind}`).join(', ');
    if (!transient.length) {
      // Nothing temporary (e.g. daily quota on every model, models not available): waiting would not help.
      const first = failures[0]?.error ?? new StudioError('provider', 'Gemini: no model could be tried');
      throw new StudioError(first.kind, `${first.message}${failures.length > 1 ? ` (all models failed: ${summary})` : ''}`, {
        code: first.code,
        ...(first.httpStatus ? { httpStatus: first.httpStatus } : {}),
      });
    }
    // Retry-After / RetryInfo: wait at least as long as the soonest model asks for.
    const asked = transient.map((f) => f.error.retryAfterMs).filter((v): v is number => typeof v === 'number');
    const retryAfter = asked.length ? Math.min(...asked) : undefined;
    const next = geminiNextWait(cfg, ctx.attempt, retryAfter, geminiTestHooks.random);
    const last = transient[transient.length - 1]!.error;
    if (!next) {
      const waited = geminiRetrySchedule(cfg).delays.reduce((a, b) => a + b, 0);
      // The runtime gives up too (this was the last allowed attempt); the message says why.
      throw new StudioError(
        last.kind,
        `Gemini stayed unavailable for about ${fmtWait(waited)} after ${ctx.attempt} attempt(s) (${summary}). Last error: ${last.message}`,
        { code: 'GEMINI_GAVE_UP' },
      );
    }
    const deferred = next.phase === 'deferred';
    // "provider" → shown as Retrying Gemini; "rate_limit" → Waiting for provider (the execution waits too).
    throw new StudioError(
      deferred ? 'rate_limit' : 'provider',
      `${models.length > 1 ? `All ${models.length} Gemini models are unavailable` : `Gemini ${primary} is unavailable`} (${summary}); ` +
        `${deferred ? 'deferring' : 'retrying'} in ${fmtWait(next.delayMs)}${retryAfter && retryAfter >= next.delayMs ? ' as Gemini asked' : ''}`,
      {
        code: deferred ? 'GEMINI_DEFERRED' : 'GEMINI_RETRY',
        retryAfterMs: next.delayMs,
        ...(last.httpStatus ? { httpStatus: last.httpStatus } : {}),
      },
    );
  }

  const fallbackUsed = usedModel !== primary;
  const content = normaliseDurations({ ...result.content, aspectRatio: prompt.aspectRatio }, prompt.durationSeconds);
  await ctx.log(
    'info',
    `Generated "${content.title}" with ${content.scenes.length} scenes using ${usedModel}${fallbackUsed ? ` (fallback for ${primary})` : ''}` +
      ` (${result.inputTokens} in / ${result.outputTokens} out tokens${ctx.attempt > 1 ? `, attempt ${ctx.attempt}` : ''})`,
  );
  return success({
    content,
    ai: {
      model: result.model,
      primaryModel: primary,
      fallbackUsed,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      simulated: result.simulated,
      attempt: ctx.attempt,
      unavailableModels: failures.map((f) => ({ model: f.model, kind: f.error.kind, httpStatus: f.error.httpStatus ?? null })),
    },
  });
};
