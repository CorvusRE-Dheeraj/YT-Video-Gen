import { StudioError, errorKindFromHttpStatus, parseRetryAfter, redactString, toStudioError } from '@studio/shared';

export interface FetchOptions extends RequestInit {
  timeoutMs?: number;
  /** Provider name for error messages. */
  provider: string;
}

/** fetch() with a timeout and normalised StudioError mapping. Never includes secrets in messages. */
export async function providerFetch(url: string, opts: FetchOptions): Promise<Response> {
  const { timeoutMs = 60_000, provider, signal, ...init } = opts;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: combined });
  } catch (err) {
    if (signal?.aborted) throw new StudioError('cancelled', `${provider}: request cancelled`);
    const e = toStudioError(err);
    throw new StudioError(e.kind === 'internal' ? 'network' : e.kind, `${provider}: ${redactString(e.message)}`, { cause: err });
  }
  return res;
}

/** Throw a StudioError for non-2xx responses, extracting the provider's error message when present. */
export async function ensureOk(res: Response, provider: string, okStatuses: number[] = []): Promise<Response> {
  if (res.ok || okStatuses.includes(res.status)) return res;
  let detail = '';
  let reason = '';
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text) as {
        error?: { message?: string; status?: string; errors?: { reason?: string }[] } | string;
        message?: string;
      };
      if (typeof body.error === 'string') detail = body.error;
      else {
        detail = body.error?.message ?? body.message ?? '';
        reason = body.error?.errors?.[0]?.reason ?? body.error?.status ?? '';
      }
    } catch {
      detail = text.slice(0, 300);
    }
  } catch {
    /* ignore body read failures */
  }
  let kind = errorKindFromHttpStatus(res.status);
  // Google returns 403 for quota exhaustion; YouTube uses reasons quotaExceeded / uploadLimitExceeded.
  if (/quota|uploadLimitExceeded|dailyLimitExceeded/i.test(reason) || /quota/i.test(detail)) kind = 'quota';
  if (/rateLimitExceeded|userRateLimitExceeded/i.test(reason)) kind = 'rate_limit';
  if (res.status === 400 && /invalid_grant/i.test(detail + reason)) kind = 'auth';
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
  throw new StudioError(kind, `${provider}: HTTP ${res.status}${reason ? ` ${reason}` : ''}${detail ? ` — ${redactString(detail)}` : ''}`, {
    httpStatus: res.status,
    code: reason || `HTTP_${res.status}`,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

export async function fetchJson<T>(url: string, opts: FetchOptions): Promise<T> {
  const res = await providerFetch(url, opts);
  await ensureOk(res, opts.provider);
  return (await res.json()) as T;
}

/** Map an SDK error that exposes `.status` (e.g. @google/genai ApiError) to a StudioError. */
export function fromSdkError(err: unknown, provider: string): StudioError {
  if (err instanceof StudioError) return err;
  const status = (err as { status?: unknown })?.status;
  const message = err instanceof Error ? err.message : String(err);
  if (typeof status === 'number') {
    let kind = errorKindFromHttpStatus(status);
    if (status === 429 && /quota_exceeded|daily/i.test(message)) kind = 'quota';
    if (status === 400 && /api key not valid|API_KEY_INVALID/i.test(message)) kind = 'auth';
    if (status === 404) kind = 'not_found';
    return new StudioError(kind, `${provider}: ${redactString(message)}`, { httpStatus: status, cause: err });
  }
  const e = toStudioError(err);
  return new StudioError(e.kind, `${provider}: ${redactString(e.message)}`, { cause: err });
}
