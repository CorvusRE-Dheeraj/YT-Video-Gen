import { ApiError } from '@google/genai';
import { describe, expect, it } from 'vitest';
import {
  GEMINI_FREE_TIER_MODELS,
  defaultNodeConfig,
  geminiRetrySchedule,
  parseNodeConfig,
  requireNodeDefinition,
  retryPolicyFor,
} from '@studio/node-registry';
import { classifyGeminiError, parseGeminiRetryDelay } from '@studio/provider-adapters';
import { StudioError } from '@studio/shared';
import { decideRetry, validateWorkflow } from '@studio/workflow-engine';
import { geminiNextWait, jitterDelay, pacificMidnight } from '../../apps/api/src/engine/handlers/ai';

/** An error shaped exactly like @google/genai's: status + the JSON error body as the message. */
const apiError = (status: number, body: unknown) => new ApiError({ status, message: JSON.stringify(body) });

const HIGH_DEMAND = {
  error: {
    code: 503,
    message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
    status: 'UNAVAILABLE',
  },
};

const rateLimited = (quotaId: string, retryDelay = '35s') => ({
  error: {
    code: 429,
    message: 'You exceeded your current quota, please check your plan and billing details.',
    status: 'RESOURCE_EXHAUSTED',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generate_content_requests', quotaId }] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
    ],
  },
});

describe('classifyGeminiError', () => {
  it('maps the real 503 "high demand" answer to a transient provider error with a readable message', () => {
    const e = classifyGeminiError(apiError(503, HIGH_DEMAND), 'gemini-3.8-flash');
    expect(e.kind).toBe('provider');
    expect(e.retryable).toBe(true);
    expect(e.code).toBe('GEMINI_UNAVAILABLE');
    expect(e.httpStatus).toBe(503);
    expect(e.message).toBe(
      'Gemini (gemini-3.8-flash): HTTP 503 UNAVAILABLE — This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
    );
  });

  it('treats 500, 502 and 504 as transient', () => {
    for (const [status, kind] of [
      [500, 'provider'],
      [502, 'provider'],
      [504, 'timeout'],
      [408, 'timeout'],
    ] as const) {
      const e = classifyGeminiError(apiError(status, { error: { code: status, message: 'x', status: 'INTERNAL' } }), 'm');
      expect(e.kind, String(status)).toBe(kind);
      expect(e.retryable).toBe(true);
    }
  });

  it('reads RetryInfo.retryDelay of a per-minute 429 as Retry-After', () => {
    const e = classifyGeminiError(apiError(429, rateLimited('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '41.5s')), 'm');
    expect(e.kind).toBe('rate_limit');
    expect(e.retryAfterMs).toBe(41_500);
    expect(e.code).toBe('GEMINI_RATE_LIMITED');
  });

  it('treats a per-day quota as quota (not worth waiting minutes for)', () => {
    const e = classifyGeminiError(apiError(429, rateLimited('GenerateRequestsPerDayPerProjectPerModel-FreeTier')), 'm');
    expect(e.kind).toBe('quota');
    expect(e.retryable).toBe(false);
    expect(e.code).toBe('GEMINI_DAILY_QUOTA');
  });

  it('maps 404 (model not available to the key), auth errors and network failures', () => {
    expect(
      classifyGeminiError(apiError(404, { error: { code: 404, message: 'models/x is not found', status: 'NOT_FOUND' } }), 'x').kind,
    ).toBe('not_found');
    expect(
      classifyGeminiError(apiError(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } }), 'x').kind,
    ).toBe('auth');
    expect(classifyGeminiError(apiError(403, { error: { code: 403, message: 'denied' } }), 'x').kind).toBe('permission');
    const net = classifyGeminiError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }), 'x');
    expect(net.kind).toBe('network');
    expect(net.retryable).toBe(true);
  });

  it('copes with a non-JSON body', () => {
    const e = classifyGeminiError(new ApiError({ status: 503, message: 'Service Unavailable' }), 'm');
    expect(e.kind).toBe('provider');
    expect(e.message).toContain('HTTP 503');
  });

  it('parses RetryInfo durations', () => {
    expect(parseGeminiRetryDelay('35s')).toBe(35_000);
    expect(parseGeminiRetryDelay('0.5s')).toBe(500);
    expect(parseGeminiRetryDelay('soon')).toBeUndefined();
    expect(parseGeminiRetryDelay(undefined)).toBeUndefined();
  });
});

describe('Gemini retry schedule', () => {
  const defaults = { maxRetries: 4, deferMinutes: 15, maxWaitMinutes: 60 };

  it('waits ~30, 60, 120, 240 s, then 15 minutes while within the maximum waiting time', () => {
    const s = geminiRetrySchedule(defaults);
    expect(s.quickRetries).toBe(4);
    expect(s.delays).toEqual([30_000, 60_000, 120_000, 240_000, 900_000, 900_000, 900_000]);
    expect(s.delays.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(60 * 60_000);
  });

  it('respects the maximum waiting time and the number of quick retries', () => {
    expect(geminiRetrySchedule({ maxRetries: 4, deferMinutes: 15, maxWaitMinutes: 2 }).delays).toEqual([30_000, 60_000]);
    expect(geminiRetrySchedule({ maxRetries: 0, deferMinutes: 15, maxWaitMinutes: 30 }).delays).toEqual([900_000, 900_000]);
    expect(geminiRetrySchedule({ maxRetries: 4, deferMinutes: 15, maxWaitMinutes: 0 }).delays).toEqual([]);
    // A quick retry is never longer than one deferral.
    expect(geminiRetrySchedule({ maxRetries: 8, deferMinutes: 5, maxWaitMinutes: 600 }).delays.slice(0, 6)).toEqual([
      30_000, 60_000, 120_000, 240_000, 300_000, 300_000,
    ]);
  });

  it('jitters quick retries by ±20 % and honours a longer Retry-After', () => {
    expect(jitterDelay(30_000, () => 0)).toBe(24_000);
    expect(jitterDelay(30_000, () => 1)).toBe(36_000);
    expect(geminiNextWait(defaults, 1, undefined, () => 0.5)).toEqual({ delayMs: 30_000, phase: 'quick_retry' });
    expect(geminiNextWait(defaults, 2, 95_000, () => 0.5)).toEqual({ delayMs: 95_000, phase: 'quick_retry' });
    expect(geminiNextWait(defaults, 5, undefined, () => 0)).toEqual({ delayMs: 900_000, phase: 'deferred' });
    expect(geminiNextWait(defaults, 8, undefined)).toBeNull();
  });

  it('gives the runtime an attempt limit that matches the schedule, also after a restart', () => {
    const def = requireNodeDefinition('ai.gemini');
    expect(retryPolicyFor(def, {}).maxAttempts).toBe(8);
    expect(retryPolicyFor(def, { maxRetries: 2, maxWaitMinutes: 10 }).maxAttempts).toBe(3);
    // The handler's wait wins over the floor: 15 minutes stays 15 minutes.
    const policy = retryPolicyFor(def, {});
    const d = decideRetry(Object.assign(new Error('x'), {}), 1, policy);
    expect(d.retry).toBe(false); // plain errors are not retried
    const deferred = decideRetry(new StudioError('rate_limit', 'busy', { retryAfterMs: 900_000 }), 5, policy, () => 1);
    expect(deferred).toMatchObject({ retry: true, delayMs: 900_000 });
    const last = decideRetry(new StudioError('provider', 'busy', { retryAfterMs: 30_000 }), 8, policy);
    expect(last.retry).toBe(false);
  });

  it('computes midnight Pacific time', () => {
    const m = pacificMidnight(new Date('2026-12-16T14:00:00Z')); // 06:00 PST
    expect(m.toISOString()).toBe('2026-12-16T08:00:00.000Z');
    const early = pacificMidnight(new Date('2026-12-16T05:00:00Z')); // 21:00 PST the day before
    expect(early.toISOString()).toBe('2026-12-15T08:00:00.000Z');
  });
});

describe('Gemini node configuration', () => {
  it('defaults to free-tier fallbacks and the documented retry settings', () => {
    const cfg = defaultNodeConfig('ai.gemini');
    expect(cfg).toMatchObject({ maxRetries: 4, deferMinutes: 15, maxWaitMinutes: 60, maxRequestsPerDay: null });
    expect((cfg.fallbackModels as string[]).every((m) => GEMINI_FREE_TIER_MODELS.includes(m))).toBe(true);
  });

  it('rejects paid-only fallback models so a run never switches to them silently', () => {
    const bad = parseNodeConfig('ai.gemini', { fallbackModels: ['gemini-3.6-flash', 'gemini-4-carbon'] });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.issues[0]?.message).toMatch(/verified free-tier access/);
    expect(parseNodeConfig('ai.gemini', { fallbackModels: [] }).success).toBe(true);
    expect(GEMINI_FREE_TIER_MODELS).not.toContain('gemini-4-neon');
    expect(GEMINI_FREE_TIER_MODELS).not.toContain('gemini-4-carbon');
  });

  it('warns when the maximum waiting time is not shorter than the execution limit', () => {
    const n = (id: string, type: string, config: Record<string, unknown> = {}) => ({
      id,
      type,
      position: { x: 0, y: 0 },
      data: { config: { ...defaultNodeConfig(type), ...config } },
    });
    const wf = (maxWaitMinutes: number) => ({
      nodes: [n('t', 'trigger.manual'), n('p', 'input.prompt', { topic: 'x' }), n('g', 'ai.gemini', { maxWaitMinutes })],
      edges: [
        { id: 'a', source: 't', target: 'p' },
        { id: 'b', source: 'p', target: 'g' },
      ],
      settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
    });
    expect(validateWorkflow(wf(60), { demoMode: true }).issues.some((i) => i.code === 'GEMINI_WAIT_EXCEEDS_LIMIT')).toBe(false);
    expect(validateWorkflow(wf(120), { demoMode: true }).issues.some((i) => i.code === 'GEMINI_WAIT_EXCEEDS_LIMIT')).toBe(true);
  });
});
