import { describe, expect, it, vi } from 'vitest';
import { StudioError } from '@studio/shared';
import {
  backoffDelay,
  buildCues,
  chunkCaptionText,
  decideRetry,
  evaluateCondition,
  isValidCron,
  isValidTimezone,
  nextRunTimes,
  scheduledIdempotencyKey,
  toRepeatSpec,
  toSrt,
  toVtt,
  withRetry,
} from '@studio/workflow-engine';
import { scheduleTriggerConfig } from '@studio/node-registry';

const policy = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 8000 };

describe('retry', () => {
  it('uses exponential backoff with bounded jitter', () => {
    expect(backoffDelay(1, policy, () => 0)).toBe(500);
    expect(backoffDelay(1, policy, () => 1)).toBe(1000);
    expect(backoffDelay(3, policy, () => 1)).toBe(4000);
    expect(backoffDelay(10, policy, () => 1)).toBe(8000); // capped
  });

  it('retries transient errors only, up to maxAttempts', () => {
    expect(decideRetry(new StudioError('network', 'reset'), 1, policy, () => 0).retry).toBe(true);
    expect(decideRetry(new StudioError('network', 'reset'), 3, policy).retry).toBe(false);
    expect(decideRetry(new StudioError('auth', 'bad key'), 1, policy).retry).toBe(false);
    expect(decideRetry(new StudioError('uncertain', 'lost'), 1, policy).retry).toBe(false);
    expect(decideRetry(new StudioError('quota', 'daily'), 1, policy).retry).toBe(false);
  });

  it('honours Retry-After when longer than the computed backoff', () => {
    const d = decideRetry(new StudioError('rate_limit', '429', { retryAfterMs: 20_000 }), 1, policy, () => 0);
    expect(d.delayMs).toBe(20_000);
  });

  it('withRetry retries then succeeds, and gives up on permanent errors', async () => {
    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw new StudioError('provider', '503');
        return 'ok';
      },
      policy,
      { sleep },
    );
    expect(result).toBe('ok');
    expect(sleep).toHaveBeenCalledTimes(2);

    await expect(
      withRetry(
        async () => {
          throw new StudioError('validation', 'bad');
        },
        policy,
        { sleep },
      ),
    ).rejects.toMatchObject({ kind: 'validation' });
  });
});

describe('schedule', () => {
  const cfg = (over: Record<string, unknown>) => scheduleTriggerConfig.parse(over);

  it('converts "every 6 hours" into an aligned cron pattern', () => {
    const spec = toRepeatSpec(cfg({ mode: 'interval', interval: 6, intervalUnit: 'hours', timezone: 'UTC' }));
    expect(spec.pattern).toBe('0 */6 * * *');
    expect(spec.description).toBe('Every 6 hours');
    const next = nextRunTimes(spec, new Date('2026-12-08T07:30:00Z'), 3).map((d) => d.toISOString());
    expect(next).toEqual(['2026-12-08T12:00:00.000Z', '2026-12-08T18:00:00.000Z', '2026-12-09T00:00:00.000Z']);
  });

  it('respects the timezone', () => {
    const spec = toRepeatSpec(cfg({ mode: 'cron', cronExpression: '0 9 * * *', timezone: 'Asia/Kolkata' }));
    expect(nextRunTimes(spec, new Date('2026-12-08T00:00:00Z'))[0]!.toISOString()).toBe('2026-12-08T03:30:00.000Z');
  });

  it('falls back to fixed intervals for non-divisible values', () => {
    const spec = toRepeatSpec(cfg({ mode: 'interval', interval: 7, intervalUnit: 'hours', timezone: 'UTC' }));
    expect(spec.pattern).toBeUndefined();
    expect(spec.every).toBe(7 * 3_600_000);
  });

  it('validates cron expressions and timezones', () => {
    expect(isValidCron('*/15 * * * *')).toBe(true);
    expect(isValidCron('* * *')).toBe(false);
    expect(isValidCron('99 * * * *')).toBe(false);
    expect(isValidTimezone('Europe/Berlin')).toBe(true);
    expect(isValidTimezone('Mars/Base')).toBe(false);
    expect(() => toRepeatSpec(cfg({ mode: 'interval', interval: 1, intervalUnit: 'hours', timezone: 'Mars/Base' }))).toThrow(/timezone/);
  });

  it('produces the same idempotency key for the same slot', () => {
    const slot = new Date('2026-12-08T12:00:00Z');
    expect(scheduledIdempotencyKey('wf1', slot)).toBe(scheduledIdempotencyKey('wf1', new Date(slot)));
    expect(scheduledIdempotencyKey('wf1', slot)).not.toBe(scheduledIdempotencyKey('wf2', slot));
  });
});

describe('condition evaluation (no code execution)', () => {
  it('compares numbers numerically and text case-insensitively for contains', () => {
    expect(evaluateCondition('10', 'greater_than', '9')).toBe(true);
    expect(evaluateCondition('10', 'equals', 10)).toBe(true);
    expect(evaluateCondition('Hello World', 'contains', 'world')).toBe(true);
    expect(evaluateCondition(['a', 'b'], 'contains', 'b')).toBe(true);
    expect(evaluateCondition('abc', 'greater_than', '1')).toBe(false);
  });

  it('treats unresolved placeholders as missing', () => {
    expect(evaluateCondition('{{content.title}}', 'exists', null)).toBe(false);
    expect(evaluateCondition('', 'not_exists', null)).toBe(true);
  });
});

describe('subtitles', () => {
  it('chunks long text within the line limit', () => {
    const chunks = chunkCaptionText('one two three four five six seven eight nine ten eleven twelve', 20);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(40);
  });

  it('builds monotonic cues and valid SRT/VTT', () => {
    const cues = buildCues([
      { text: 'First scene text', start: 0, duration: 3 },
      { text: 'Second scene', start: 3, duration: 2 },
    ]);
    expect(cues.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < cues.length; i++) expect(cues[i]!.start).toBeGreaterThanOrEqual(cues[i - 1]!.end - 1e-9);
    expect(toSrt(cues)).toMatch(/^1\r?\n00:00:00,000 --> /);
    expect(toVtt(cues)).toMatch(/^WEBVTT/);
  });
});
