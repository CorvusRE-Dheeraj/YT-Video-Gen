import { z } from 'zod';

/**
 * Environment validation. The process refuses to start with an invalid
 * configuration; production additionally requires strong secrets.
 */

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    FRONTEND_URL: z.string().url().default('http://localhost:5173'),
    /** Public base URL of the API (used for OAuth redirect defaults and media links). */
    API_URL: z.string().url().default('http://localhost:4000'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
    /** bullmq (production) or inline (tests / single-process development without Redis). */
    QUEUE_DRIVER: z.enum(['bullmq', 'inline']).default('bullmq'),
    AUTH_SECRET: z.string().min(32, 'AUTH_SECRET must be at least 32 characters'),
    /** 32-byte key, base64 or hex encoded, used for AES-256-GCM credential encryption. */
    ENCRYPTION_KEY: z.string().min(32),
    SESSION_TTL_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 30)
      .default(12),
    ALLOW_REGISTRATION: bool,
    GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
    GOOGLE_VIDEO_MODEL: z.string().default('gemini-omni-1.2-flash'),
    GOOGLE_CLIENT_ID: z.string().optional().default(''),
    GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
    GOOGLE_REDIRECT_URI: z.string().optional().default(''),
    /** Contact (email or website) for the Wikimedia User-Agent; required by the Wikimedia Commons provider in real mode. */
    WIKIMEDIA_CONTACT: z.string().trim().max(200).optional().default(''),
    STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_ROOT: z.string().default('./storage'),
    STORAGE_BUCKET: z.string().optional().default(''),
    S3_REGION: z.string().optional().default('auto'),
    S3_ENDPOINT: z.string().optional().default(''),
    S3_ACCESS_KEY_ID: z.string().optional().default(''),
    S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
    FFMPEG_PATH: z.string().optional().default(''),
    FFPROBE_PATH: z.string().optional().default(''),
    FONT_FILE: z.string().optional().default(''),
    WORK_DIR: z.string().default('./.local/work'),
    /** Piper local text-to-speech (free, offline). Relative paths are resolved from the repository root. */
    PIPER_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    /** Folder created by `npm run setup:piper` (venv/, models/, temp/). */
    PIPER_HOME: z.string().default('./.local/piper'),
    /** Empty = <PIPER_HOME>/models. */
    PIPER_MODELS_DIR: z.string().optional().default(''),
    /** Empty = the project venv. Otherwise a python interpreter (runs `-m piper_tts`) or a `piper` executable. */
    PIPER_EXECUTABLE: z.string().optional().default(''),
    PIPER_DEFAULT_VOICE: z
      .string()
      .regex(/^[a-z]{2,3}_[A-Z]{2}-[a-z0-9_]{1,40}-(x_low|low|medium|high)$/, 'Use a Piper voice id such as en_US-ljspeech-medium')
      .default('en_US-ljspeech-medium'),
    PIPER_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(5_000)
      .max(30 * 60_000)
      .default(120_000),
    PIPER_MAX_CONCURRENT_JOBS: z.coerce.number().int().min(1).max(8).default(1),
    /** Maximum narration characters per scene (and per preview: min(this, 600)). */
    PIPER_MAX_CHARS: z.coerce.number().int().min(100).max(20_000).default(5_000),
    /** Initial value for the runtime demo/real switch (stored in the database after first boot). */
    DEMO_MODE: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    DEFAULT_TIMEZONE: z.string().default('UTC'),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
    RENDER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
    TRUST_PROXY: bool,
    /**
     * Session cookie SameSite. `strict` (default) suits a same-origin deployment (Vite proxy, nginx in Docker).
     * `lax` suits a frontend and an API on sibling subdomains (app.example.com + api.example.com).
     * `none` is needed only when the frontend is on another site (for example GitHub Pages); it forces Secure (HTTPS).
     */
    COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).default('strict'),
    /** Extra browser origins allowed by CORS and the CSRF Origin check (comma-separated), besides FRONTEND_URL's origin. */
    CORS_ORIGINS: z.string().optional().default(''),
  })
  .superRefine((env, ctx) => {
    for (const o of env.CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (!/^https?:\/\/[^/\s]+$/.test(o))
        ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: `"${o}" is not an origin (scheme://host[:port], no path)` });
    }
    if (env.COOKIE_SAMESITE === 'none' && env.NODE_ENV === 'production' && !env.API_URL.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SAMESITE'],
        message: 'COOKIE_SAMESITE=none requires an https:// API_URL (Secure cookies)',
      });
    }
    if (env.NODE_ENV === 'production') {
      if (/change-me|example|dev-only/i.test(env.AUTH_SECRET)) {
        ctx.addIssue({ code: 'custom', path: ['AUTH_SECRET'], message: 'Use a random production secret' });
      }
      if (env.QUEUE_DRIVER !== 'bullmq') {
        ctx.addIssue({ code: 'custom', path: ['QUEUE_DRIVER'], message: 'Production requires QUEUE_DRIVER=bullmq' });
      }
    }
    if (env.STORAGE_PROVIDER === 's3' && (!env.STORAGE_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_BUCKET'],
        message: 'S3 storage requires STORAGE_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY',
      });
    }
  });

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${lines}\nSee .env.example.`);
  }
  return parsed.data;
}

export function env(): Env {
  cached ??= loadEnv();
  return cached;
}

/** For tests only. */
export function setEnvForTests(next: Env): void {
  cached = next;
}

export function googleOAuthConfigured(e: Env = env()): boolean {
  return Boolean(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET);
}

/** Browser origins allowed to call the API with credentials (CORS) and to send state-changing requests (CSRF). */
export function allowedOrigins(e: Env = env()): string[] {
  const extra = e.CORS_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([new URL(e.FRONTEND_URL).origin, ...extra])];
}

/** Session cookie attributes. SameSite=None is only valid together with Secure. */
export function sessionCookieOptions(e: Env = env()): { sameSite: 'strict' | 'lax' | 'none'; secure: boolean } {
  return { sameSite: e.COOKIE_SAMESITE, secure: e.NODE_ENV === 'production' || e.COOKIE_SAMESITE === 'none' };
}

/** Frontend URL for redirects (OAuth callback), without a trailing slash; may include a base path such as /YT-Video-Gen. */
export function frontendBase(e: Env = env()): string {
  return e.FRONTEND_URL.replace(/\/+$/, '');
}

export function googleRedirectUri(e: Env = env()): string {
  return e.GOOGLE_REDIRECT_URI || `${e.API_URL}/api/integrations/youtube/callback`;
}
