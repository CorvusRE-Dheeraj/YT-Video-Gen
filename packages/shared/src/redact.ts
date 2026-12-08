/**
 * Secret redaction used before anything is written to logs, execution outputs,
 * error messages or exports.
 */

const SECRET_KEY_RE =
  /(pass(word)?|secret|token|api[-_]?key|apikey|authorization|cookie|credential|private[-_]?key|refresh|access[-_]?key|client[-_]?secret|encrypted)/i;

const INLINE_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /ya29\.[0-9A-Za-z_-]{20,}/g, // Google OAuth access tokens
  /1\/\/[0-9A-Za-z_-]{30,}/g, // Google refresh tokens
  /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /([?&](?:key|access_token|token|api_key)=)[^&\s"']+/gi,
];

export const REDACTED = '[REDACTED]';

export function redactString(input: string): string {
  let out = input;
  for (const re of INLINE_PATTERNS) {
    out = out.replace(re, (match, prefix?: string) =>
      typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}${REDACTED}` : REDACTED,
    );
  }
  return out;
}

export function redact<T>(value: T, depth = 0): T {
  if (depth > 12) return value;
  if (typeof value === 'string') return redactString(value) as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1)) as T;
  if (value && typeof value === 'object') {
    if (value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) && v !== null && v !== undefined && v !== '' ? REDACTED : redact(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

/** Show only the last 4 characters of a secret. */
export function maskSecret(secret: string | undefined | null): string {
  if (!secret) return '';
  if (secret.length <= 8) return '••••';
  return `••••${secret.slice(-4)}`;
}
