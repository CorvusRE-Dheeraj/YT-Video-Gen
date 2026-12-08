import { describe, expect, it } from 'vitest';
import {
  StudioError,
  checkBudget,
  budgetSchema,
  errorKindFromHttpStatus,
  estimateGeminiCost,
  estimateTtsCost,
  estimateVideoGenerationCost,
  extractVariables,
  maskSecret,
  parseRetryAfter,
  parseVideoContent,
  pricingSchema,
  redact,
  redactString,
  resolveDeep,
  resolveTemplate,
  toStudioError,
} from '@studio/shared';

describe('template variables', () => {
  it('extracts unique variables in order', () => {
    expect(extractVariables('{{topic}} for {{ target_audience }} — {{topic}} {{content.title}}')).toEqual([
      'topic',
      'target_audience',
      'content.title',
    ]);
  });

  it('resolves values and reports missing ones without altering them', () => {
    const r = resolveTemplate('About {{topic}} in {{lang}} ({{tags}})', { topic: 'AI', tags: ['a', 'b'] });
    expect(r.text).toBe('About AI in {{lang}} (a, b)');
    expect(r.missing).toEqual(['lang']);
  });

  it('resolves dotted and array paths', () => {
    expect(resolveTemplate('{{content.tags.1}}', { content: { tags: ['x', 'y'] } }).text).toBe('y');
  });

  it('never walks the prototype chain', () => {
    const r = resolveTemplate('{{constructor.name}} {{__proto__}} {{toString}}', {});
    expect(r.missing).toEqual(['constructor.name', '__proto__', 'toString']);
  });

  it('does not evaluate expressions', () => {
    const r = resolveTemplate('{{ process.exit(1) }} {{1+1}}', { process: {} });
    expect(r.text).toBe('{{ process.exit(1) }} {{1+1}}');
  });

  it('resolveDeep keeps raw values for single placeholders and drops forbidden keys', () => {
    const out = resolveDeep({ tags: '{{content.tags}}', title: 'T: {{content.title}}', __proto__x: 1 } as Record<string, unknown>, {
      content: { tags: ['a', 'b'], title: 'Hello' },
    });
    expect(out.tags).toEqual(['a', 'b']);
    expect(out.title).toBe('T: Hello');
  });
});

describe('Gemini structured output parsing', () => {
  const valid = {
    title: 'How AI helps',
    description: 'A short explainer #ai',
    language: 'en-US',
    durationSeconds: 30,
    aspectRatio: '16:9',
    script: 'Hello world',
    scenes: [{ sceneId: 1, durationSeconds: 30, narration: 'Hello', visualPrompt: 'Office', subtitleText: 'Hello', transition: 'zoom' }],
    tags: ['ai'],
    hashtags: ['#ai'],
    thumbnailPrompt: 'Robot',
    callToAction: 'Subscribe',
  };

  it('parses JSON wrapped in a markdown fence and normalises unknown transitions', () => {
    const r = parseVideoContent('```json\n' + JSON.stringify(valid) + '\n```');
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.scenes[0]!.transition).toBe('cut');
  });

  it('rejects invalid JSON', () => {
    const r = parseVideoContent('{not json');
    expect(r).toEqual({ success: false, error: 'Model response is not valid JSON' });
  });

  it('rejects titles with angle brackets and duplicate scene ids', () => {
    const r = parseVideoContent(JSON.stringify({ ...valid, title: '<script>x', scenes: [valid.scenes[0], valid.scenes[0]] }));
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error).toMatch(/title/);
      expect(r.error).toMatch(/Duplicate sceneId/);
    }
  });

  it('rejects missing required fields', () => {
    const { scenes: _scenes, ...rest } = valid;
    expect(parseVideoContent(JSON.stringify(rest)).success).toBe(false);
  });
});

describe('cost estimation and budgets', () => {
  const pricing = pricingSchema.parse({
    geminiInputPer1MTokens: 0.1,
    geminiOutputPer1MTokens: 0.4,
    videoGenerationPerSecond: 0.05,
    ttsPer1MCharacters: 16,
  });

  it('defaults every price to zero (no hard-coded pricing)', () => {
    const p = pricingSchema.parse({});
    expect(estimateGeminiCost(p, 1e6, 1e6)).toBe(0);
    expect(p.lastVerifiedAt).toBeNull();
  });

  it('computes estimates from admin-configured prices', () => {
    expect(estimateGeminiCost(pricing, 1_000_000, 500_000)).toBeCloseTo(0.3, 6);
    expect(estimateVideoGenerationCost(pricing, 8)).toBeCloseTo(0.4, 6);
    expect(estimateTtsCost(pricing, 2_000)).toBeCloseTo(0.032, 6);
  });

  it('applies the lower per-execution limit and treats limits as inclusive', () => {
    const budget = budgetSchema.parse({ maxCostPerExecution: 1, dailyBudget: 5 });
    const base = { budget, spentToday: 0, spentThisMonth: 0 };
    expect(checkBudget({ ...base, estimatedCost: 0.5, spentThisExecution: 0.5 }).allowed).toBe(true);
    expect(checkBudget({ ...base, estimatedCost: 0.6, spentThisExecution: 0.5 }).allowed).toBe(false);
    expect(checkBudget({ ...base, estimatedCost: 0.3, spentThisExecution: 0, workflowMaxCostPerExecution: 0.2 }).allowed).toBe(false);
    const daily = checkBudget({ ...base, estimatedCost: 0.5, spentThisExecution: 0, spentToday: 4.8 });
    expect(daily.allowed).toBe(false);
    expect(daily.reason).toMatch(/Daily budget/);
  });
});

describe('secret redaction', () => {
  it('redacts secret-named keys recursively', () => {
    const out = redact({ apiKey: 'abc', nested: { refresh_token: 'r', ok: 'fine' }, list: [{ password: 'p' }] });
    expect(out).toEqual({ apiKey: '[REDACTED]', nested: { refresh_token: '[REDACTED]', ok: 'fine' }, list: [{ password: '[REDACTED]' }] });
  });

  it('redacts inline Google keys, bearer tokens and query-string keys', () => {
    const s = redactString(
      'key AIzaSyA1234567890abcdefghijklmnopqrstuv Bearer abcdefghijklmnopqrstuvwxyz https://x.test/?key=secret123&a=1',
    );
    expect(s).not.toMatch(/AIzaSy|abcdefghijklmnop|secret123/);
    expect(s).toContain('?key=[REDACTED]&a=1');
  });

  it('masks all but the last 4 characters', () => {
    expect(maskSecret('AIzaSyEXAMPLEKEY1234')).toMatch(/1234$/);
    expect(maskSecret('AIzaSyEXAMPLEKEY1234')).not.toContain('AIza');
    expect(maskSecret('short')).not.toContain('short');
    expect(maskSecret(null)).toBe('');
  });
});

describe('error taxonomy', () => {
  it('maps HTTP status codes', () => {
    expect(errorKindFromHttpStatus(401)).toBe('auth');
    expect(errorKindFromHttpStatus(429)).toBe('rate_limit');
    expect(errorKindFromHttpStatus(503)).toBe('provider');
    expect(errorKindFromHttpStatus(400)).toBe('validation');
  });

  it('only treats transient kinds as retryable', () => {
    expect(new StudioError('network', 'x').retryable).toBe(true);
    expect(new StudioError('quota', 'x').retryable).toBe(false);
    expect(new StudioError('uncertain', 'x').retryable).toBe(false);
    expect(new StudioError('auth', 'x').retryable).toBe(false);
  });

  it('normalises network errors', () => {
    const e = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    expect(toStudioError(e).kind).toBe('network');
    expect(toStudioError('boom').kind).toBe('internal');
  });

  it('parses Retry-After seconds and dates', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter('soon')).toBeUndefined();
  });
});
