import { DemoContentProvider, GeminiContentProvider, type ContentProvider, type ContentResult } from '@studio/provider-adapters';
import { StudioError, estimateGeminiCost, type VideoContent } from '@studio/shared';
import { withRetry } from '@studio/workflow-engine';
import { z } from 'zod';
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
  systemInstruction: string;
  temperature: number;
  maxOutputTokens: number;
  timeoutSeconds: number;
  maxRetries: number;
}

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

  let provider: ContentProvider;
  if (ctx.isDemo) {
    provider = new DemoContentProvider({ failRate: ctx.demoFailureRate });
    await ctx.log('info', 'DEMO MODE: generating simulated content offline (no Gemini request sent)');
  } else {
    const cred = await ctx.credential<{ apiKey: string }>(['gemini'], true);
    provider = new GeminiContentProvider(cred!.data.apiKey);
  }

  const estimatedInput = Math.ceil((cfg.systemInstruction.length + prompt.text.length) / 4);
  await ctx.assertBudget(estimateGeminiCost(ctx.pricing, estimatedInput, cfg.maxOutputTokens));

  const request = {
    model: cfg.model || ctx.app.env.GEMINI_MODEL,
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

  const call = async (text: string): Promise<ContentResult> =>
    withRetry(
      async () => {
        try {
          const r = await provider.generate({ ...request, prompt: text });
          await ctx.chargeUsage({
            provider: 'gemini',
            operation: 'generateContent',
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
              operation: 'generateContent (invalid output)',
              inputTokens: d.inputTokens ?? 0,
              outputTokens: d.outputTokens ?? 0,
              estimatedCost: estimateGeminiCost(ctx.pricing, d.inputTokens ?? 0, d.outputTokens ?? 0),
            });
          }
          throw err;
        }
      },
      { maxAttempts: cfg.maxRetries + 1, baseDelayMs: 2000, maxDelayMs: 30_000 },
      {
        signal: ctx.signal,
        onRetry: (d) => void ctx.log('warn', `${d.error.message} — ${d.reason}`),
      },
    );

  let result: ContentResult;
  try {
    result = await call(prompt.text);
  } catch (err) {
    // One corrective attempt for malformed structured output.
    if (err instanceof StudioError && err.kind === 'validation' && /schema validation|not valid JSON/.test(err.message)) {
      await ctx.log('warn', `${err.message} — asking the model to correct its output once`);
      result = await call(
        `${prompt.text}\n\nYour previous answer was rejected: ${err.message}. Return ONLY valid JSON matching the schema.`,
      );
    } else throw err;
  }

  const content = normaliseDurations({ ...result.content, aspectRatio: prompt.aspectRatio }, prompt.durationSeconds);
  await ctx.log(
    'info',
    `Generated "${content.title}" with ${content.scenes.length} scenes (${result.inputTokens} in / ${result.outputTokens} out tokens)`,
  );
  return success({
    content,
    ai: { model: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens, simulated: result.simulated },
  });
};
