import { type StudioError, toStudioError } from '@studio/shared';

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/**
 * Exponential backoff with "full jitter": delay = random(0, min(max, base * 2^(attempt-1))).
 * `random` is injectable for deterministic tests.
 */
export function backoffDelay(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  // Keep at least half the window so retries are not immediate.
  return Math.round(exp / 2 + random() * (exp / 2));
}

export interface RetryDecision {
  retry: boolean;
  delayMs: number;
  reason: string;
  error: StudioError;
}

/**
 * Decide whether a failed attempt should be retried. Only transient errors are
 * retried; auth/validation/permission/quota/budget/uncertain errors are not.
 * A provider Retry-After value takes precedence over computed backoff.
 */
export function decideRetry(err: unknown, attempt: number, policy: RetryPolicy, random: () => number = Math.random): RetryDecision {
  const error = toStudioError(err);
  if (!error.retryable) {
    return { retry: false, delayMs: 0, reason: `Not retryable (${error.kind})`, error };
  }
  if (attempt >= policy.maxAttempts) {
    return { retry: false, delayMs: 0, reason: `Gave up after ${attempt} attempt(s)`, error };
  }
  const computed = backoffDelay(attempt, policy, random);
  const delayMs =
    error.retryAfterMs !== undefined
      ? Math.min(Math.max(error.retryAfterMs, computed), Math.max(policy.maxDelayMs, error.retryAfterMs))
      : computed;
  return { retry: true, delayMs, reason: `Transient ${error.kind} error, retry ${attempt + 1}/${policy.maxAttempts}`, error };
}

/** Run `fn` with in-process retries (used inside a node for short provider calls). */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  policy: RetryPolicy,
  opts: { signal?: AbortSignal; onRetry?: (d: RetryDecision, attempt: number) => void; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const decision = decideRetry(err, attempt, policy);
      if (!decision.retry || opts.signal?.aborted) throw decision.error;
      opts.onRetry?.(decision, attempt);
      await sleep(decision.delayMs);
    }
  }
}
