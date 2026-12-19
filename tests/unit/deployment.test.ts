import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowedOrigins, frontendBase, loadEnv, sessionCookieOptions } from '../../apps/api/src/config/env';

const base = {
  DATABASE_URL: 'postgresql://studio:studio@127.0.0.1:5432/studio',
  AUTH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
};

describe('deployment environment (cookies, CORS, frontend URL)', () => {
  it('defaults to a same-origin deployment: SameSite=Strict, one allowed origin', () => {
    const e = loadEnv({ ...base, NODE_ENV: 'development' });
    expect(sessionCookieOptions(e)).toEqual({ sameSite: 'strict', secure: false });
    expect(allowedOrigins(e)).toEqual(['http://localhost:5173']);
    expect(e.DEMO_MODE).toBe(true);
  });

  it('production always uses Secure cookies and requires the BullMQ queue', () => {
    expect(sessionCookieOptions(loadEnv({ ...base, NODE_ENV: 'production' }))).toEqual({ sameSite: 'strict', secure: true });
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', QUEUE_DRIVER: 'inline' })).toThrow(/QUEUE_DRIVER/);
  });

  it('supports a GitHub Pages frontend with a base path and a separately hosted HTTPS API', () => {
    const e = loadEnv({
      ...base,
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://org.github.io/YT-Video-Gen/',
      API_URL: 'https://api.example.test',
      COOKIE_SAMESITE: 'none',
      CORS_ORIGINS: 'https://studio.example.test, https://org.github.io',
    });
    expect(sessionCookieOptions(e)).toEqual({ sameSite: 'none', secure: true });
    expect(allowedOrigins(e)).toEqual(['https://org.github.io', 'https://studio.example.test']);
    expect(frontendBase(e)).toBe('https://org.github.io/YT-Video-Gen');
  });

  it('SameSite=None forces Secure even outside production', () => {
    expect(sessionCookieOptions(loadEnv({ ...base, NODE_ENV: 'development', COOKIE_SAMESITE: 'none' }))).toEqual({
      sameSite: 'none',
      secure: true,
    });
  });

  it('rejects SameSite=None with a plain-http production API and malformed CORS origins', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', COOKIE_SAMESITE: 'none', API_URL: 'http://api.example.test' })).toThrow(
      /COOKIE_SAMESITE/,
    );
    expect(() => loadEnv({ ...base, CORS_ORIGINS: 'https://org.github.io/YT-Video-Gen' })).toThrow(/CORS_ORIGINS/);
    expect(() => loadEnv({ ...base, CORS_ORIGINS: '*' })).toThrow(/CORS_ORIGINS/);
    expect(() => loadEnv({ ...base, COOKIE_SAMESITE: 'off' })).toThrow(/COOKIE_SAMESITE/);
  });
});

describe('web app URL configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function load(env: Record<string, string>) {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    return import('../../apps/web/src/lib/config');
  }

  it('same origin by default: relative /api paths', async () => {
    const c = await load({ VITE_API_BASE_URL: '', VITE_REQUIRE_API_URL: '', BASE_URL: '/' });
    expect(c.API_ROOT).toBe('/api');
    expect(c.CROSS_ORIGIN_API).toBe(false);
    expect(c.BACKEND_CONFIGURED).toBe(true);
    expect(c.apiUrl('/api/videos/1/file')).toBe('/api/videos/1/file');
    expect(c.ROUTER_BASENAME).toBe('');
    expect(c.appUrl('/executions/x')).toBe('/executions/x');
  });

  it('hosted API and base path (GitHub Pages)', async () => {
    const c = await load({ VITE_API_BASE_URL: 'https://api.example.test/', VITE_REQUIRE_API_URL: 'true', BASE_URL: '/YT-Video-Gen/' });
    expect(c.API_ROOT).toBe('https://api.example.test/api');
    expect(c.CROSS_ORIGIN_API).toBe(true);
    expect(c.BACKEND_CONFIGURED).toBe(true);
    expect(c.apiUrl('/api/videos/1/file?download=1')).toBe('https://api.example.test/api/videos/1/file?download=1');
    expect(c.apiUrl('/api')).toBe('https://api.example.test/api');
    expect(c.apiUrl('https://cdn.example.test/x.mp4')).toBe('https://cdn.example.test/x.mp4');
    expect(c.ROUTER_BASENAME).toBe('/YT-Video-Gen');
    expect(c.appUrl('/executions/x')).toBe('/YT-Video-Gen/executions/x');
  });

  it('reports a missing backend URL when the build requires one', async () => {
    const c = await load({ VITE_API_BASE_URL: '', VITE_REQUIRE_API_URL: 'true', BASE_URL: '/YT-Video-Gen/' });
    expect(c.BACKEND_CONFIGURED).toBe(false);
  });
});
