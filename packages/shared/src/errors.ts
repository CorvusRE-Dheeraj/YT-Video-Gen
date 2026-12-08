/**
 * Error taxonomy used across providers and the execution engine. The `kind`
 * determines retry behaviour: only transient kinds are retried automatically.
 */
export const ERROR_KINDS = [
  'auth', // invalid/expired/revoked credentials — permanent
  'permission', // authenticated but not allowed — permanent
  'validation', // bad input/config/model output — permanent
  'not_found', // permanent
  'conflict', // duplicate / already done — permanent
  'budget', // configured cost limits — permanent for this run
  'quota', // provider quota exhausted (daily) — permanent for this run
  'rate_limit', // short-term throttling — transient
  'network', // connection reset, DNS, etc — transient
  'timeout', // transient
  'provider', // provider 5xx — transient
  'uncertain', // outcome unknown (e.g. upload response lost) — must reconcile, never blindly retry
  'cancelled',
  'internal',
] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

const TRANSIENT: ReadonlySet<ErrorKind> = new Set(['rate_limit', 'network', 'timeout', 'provider']);

export class StudioError extends Error {
  readonly kind: ErrorKind;
  readonly code: string;
  readonly retryAfterMs: number | undefined;
  readonly httpStatus: number | undefined;
  readonly details: unknown;

  constructor(
    kind: ErrorKind,
    message: string,
    opts: { code?: string; retryAfterMs?: number; httpStatus?: number; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'StudioError';
    this.kind = kind;
    this.code = opts.code ?? kind.toUpperCase();
    this.retryAfterMs = opts.retryAfterMs;
    this.httpStatus = opts.httpStatus;
    this.details = opts.details;
  }

  get retryable(): boolean {
    return TRANSIENT.has(this.kind);
  }
}

export function isStudioError(err: unknown): err is StudioError {
  return err instanceof StudioError;
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return undefined;
}

/** Map an HTTP status from an external provider to an error kind. */
export function errorKindFromHttpStatus(status: number): ErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'provider';
  return 'validation';
}

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Normalise any thrown value into a StudioError. */
export function toStudioError(err: unknown): StudioError {
  if (err instanceof StudioError) return err;
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const causeCode = (err.cause as { code?: unknown } | undefined)?.code;
    if (err.name === 'AbortError' || err.name === 'TimeoutError') {
      return new StudioError('timeout', err.message || 'Operation timed out', { cause: err });
    }
    if (
      (typeof code === 'string' && NETWORK_CODES.has(code)) ||
      (typeof causeCode === 'string' && NETWORK_CODES.has(causeCode)) ||
      err.message === 'fetch failed'
    ) {
      return new StudioError('network', `Network error: ${err.message}`, { cause: err });
    }
    return new StudioError('internal', err.message, { cause: err });
  }
  return new StudioError('internal', String(err));
}
