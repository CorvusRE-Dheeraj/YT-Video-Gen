import { CSRF_HEADER, CSRF_HEADER_VALUE } from '@studio/shared';
import { API_ROOT, CROSS_ORIGIN_API } from './config';

/** Error returned by the API ({ error: { code, message, details } }). */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public requestId?: string,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | boolean | null | undefined>;

function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return s ? `${path}${path.includes('?') ? '&' : '?'}${s}` : path;
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const res = await fetch(withQuery(`${API_ROOT}${path}`, query), {
    method,
    // A separately hosted API needs the session cookie on cross-origin requests.
    credentials: CROSS_ORIGIN_API ? 'include' : 'same-origin',
    headers: {
      Accept: 'application/json',
      // Custom header + Origin check = CSRF protection for cookie sessions.
      [CSRF_HEADER]: CSRF_HEADER_VALUE,
      ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string; details?: unknown; requestId?: string } } | null)?.error;
    if (res.status === 401 && !path.startsWith('/auth/')) onUnauthorized?.();
    throw new ApiError(
      res.status,
      err?.code ?? `HTTP_${res.status}`,
      err?.message ?? res.statusText ?? 'Request failed',
      err?.details,
      err?.requestId,
    );
  }
  return data as T;
}

export const api = {
  get: <T>(path: string, query?: Query) => request<T>('GET', path, undefined, query),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  delete: <T = void>(path: string) => request<T>('DELETE', path),
  upload: <T>(path: string, form: FormData) => request<T>('POST', path, form),
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const issues = Array.isArray(err.details) ? (err.details as { path?: string; message?: string }[]) : [];
    if (issues.length && issues[0]?.message)
      return `${err.message}: ${issues
        .slice(0, 4)
        .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))
        .join('; ')}`;
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}
