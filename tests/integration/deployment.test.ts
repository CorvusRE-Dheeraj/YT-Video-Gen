import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, client, createHarness, registerAdmin, resetDatabase, type Harness } from './harness';

/**
 * Cross-site deployment: frontend on GitHub Pages (https://org.github.io/YT-Video-Gen/), API on its own HTTPS host.
 * Same codebase, opt-in through COOKIE_SAMESITE=none and FRONTEND_URL/CORS_ORIGINS.
 */
const PAGES_ORIGIN = 'https://org.github.io';

let h: Harness;
let crossSite: Express;

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  await registerAdmin(client(h.server));
  const { loadEnv } = await import('../../apps/api/src/config/env');
  const { createContext } = await import('../../apps/api/src/context');
  const { createRuntime } = await import('../../apps/api/src/bootstrap');
  const { createApp } = await import('../../apps/api/src/app');
  const ctx = createContext({
    env: loadEnv({
      ...process.env,
      FRONTEND_URL: `${PAGES_ORIGIN}/YT-Video-Gen/`,
      API_URL: 'https://api.example.test',
      COOKIE_SAMESITE: 'none',
      CORS_ORIGINS: 'https://studio.example.test',
    }),
  });
  crossSite = createApp(ctx, createRuntime(ctx));
});

afterAll(async () => {
  await h.close();
});

describe('cross-site frontend (GitHub Pages) with a hosted API', () => {
  it('answers CORS preflight for the Pages origin with credentials allowed', async () => {
    const res = await request(crossSite)
      .options('/api/auth/login')
      .set('Origin', PAGES_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-studio-csrf');
    expect(res.status).toBeLessThan(300);
    expect(res.headers['access-control-allow-origin']).toBe(PAGES_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does not grant CORS to other origins', async () => {
    const res = await request(crossSite)
      .options('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('issues a SameSite=None; Secure; HttpOnly session cookie that authenticates later requests', async () => {
    const login = await request(crossSite)
      .post('/api/auth/login')
      .set('Origin', PAGES_ORIGIN)
      .set('x-studio-csrf', '1')
      .send({ email: ADMIN.email, password: ADMIN.password });
    expect(login.status).toBe(200);
    expect(login.headers['access-control-allow-origin']).toBe(PAGES_ORIGIN);
    const cookie = String(login.headers['set-cookie']);
    expect(cookie).toMatch(/SameSite=None/i);
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/HttpOnly/i);
    const token = /studio_session=([^;]+)/.exec(cookie)?.[1];
    expect(token).toBeTruthy();
    const me = await request(crossSite).get('/api/auth/me').set('Origin', PAGES_ORIGIN).set('Cookie', `studio_session=${token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('ADMIN');
    // Media is embedded cross-origin (<video src> on the Pages site).
    expect(me.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });

  it('still rejects state-changing requests from origins that are not allowed', async () => {
    const res = await request(crossSite)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .set('x-studio-csrf', '1')
      .send({ email: ADMIN.email, password: ADMIN.password });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF');
  });

  it('accepts the extra origin from CORS_ORIGINS', async () => {
    const res = await request(crossSite)
      .post('/api/auth/login')
      .set('Origin', 'https://studio.example.test')
      .set('x-studio-csrf', '1')
      .send({ email: ADMIN.email, password: ADMIN.password });
    expect(res.status).toBe(200);
  });

  it('keeps the default same-origin deployment on SameSite=Strict and same-site resource policy', async () => {
    const res = await client(h.server).post('/auth/login', { email: ADMIN.email, password: ADMIN.password });
    expect(res.status).toBe(200);
    expect(String(res.headers['set-cookie'])).toMatch(/SameSite=Strict/i);
    expect(res.headers['cross-origin-resource-policy']).toBe('same-site');
  });
});
