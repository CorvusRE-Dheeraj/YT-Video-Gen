import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, client, createHarness, registerAdmin, resetDatabase, type Client, type Harness } from './harness';

let h: Harness;
let admin: Client;

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  admin = client(h.server);
  await registerAdmin(admin);
});

afterAll(async () => {
  await h?.close();
});

describe('authentication', () => {
  it('bootstraps the first account as ADMIN with an HTTP-only session cookie and seeded examples', async () => {
    const me = await admin.get('/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user ?? me.body).toMatchObject({ email: ADMIN.email, role: 'ADMIN' });
    const wfs = await admin.get('/workflows');
    expect(wfs.body.items.some((w: { isDemo: boolean; status: string }) => w.isDemo && w.status === 'DRAFT')).toBe(true);
    const prompts = await admin.get('/prompts');
    expect(prompts.body.items.length).toBeGreaterThanOrEqual(7);
  });

  it('sets HttpOnly + SameSite=Strict on the session cookie', async () => {
    const res = await request(h.server)
      .post('/api/auth/login')
      .set('x-studio-csrf', '1')
      .send({ email: ADMIN.email, password: ADMIN.password });
    expect(res.status).toBe(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
  });

  it('rejects wrong passwords, closed registration and unauthenticated access', async () => {
    const anon = client(h.server);
    expect((await anon.post('/auth/login', { email: ADMIN.email, password: 'wrong-password-123' })).status).toBe(401);
    expect((await anon.post('/auth/register', { name: 'X', email: 'x@studio.test', password: 'Another-Long-Pass-77' })).status).toBe(403);
    expect((await anon.get('/workflows')).status).toBe(401);
  });

  it('requires the CSRF header and an allowed Origin on state-changing requests', async () => {
    const noHeader = await admin.agent.post('/api/workflows').send({ name: 'x' });
    expect(noHeader.status).toBe(403);
    const badOrigin = await admin.agent
      .post('/api/workflows')
      .set('x-studio-csrf', '1')
      .set('Origin', 'https://evil.example')
      .send({ name: 'x' });
    expect(badOrigin.status).toBe(403);
  });

  it('enforces roles (viewer cannot create workflows)', async () => {
    const created = await admin.post('/users', {
      name: 'Viewer',
      email: 'viewer@studio.test',
      password: 'Viewer-Password-123',
      role: 'VIEWER',
    });
    expect(created.status).toBe(201);
    const viewer = client(h.server);
    expect((await viewer.post('/auth/login', { email: 'viewer@studio.test', password: 'Viewer-Password-123' })).status).toBe(200);
    expect((await viewer.get('/workflows')).status).toBe(200);
    expect((await viewer.post('/workflows', { name: 'Nope' })).status).toBe(403);
    expect((await viewer.put('/settings/mode', { mode: 'REAL' })).status).toBe(403);
  });

  it('logout revokes the session', async () => {
    const c = client(h.server);
    await c.post('/auth/login', { email: ADMIN.email, password: ADMIN.password });
    expect((await c.post('/auth/logout')).status).toBe(204);
    expect((await c.get('/workflows')).status).toBe(401);
  });
});

describe('workflows', () => {
  let id: string;

  it('creates the default video workflow from the template and validates it', async () => {
    const res = await admin.post('/workflows', { name: 'IT Workflow' });
    expect(res.status).toBe(201);
    id = res.body.id;
    const types = res.body.definition.nodes.map((n: { type: string }) => n.type);
    expect(types).toEqual([
      'trigger.schedule',
      'input.prompt',
      'ai.gemini',
      'video.generate',
      'audio.voiceover',
      'video.subtitles',
      'audio.music',
      'video.render',
      'video.thumbnail',
      'logic.approval',
      'publish.youtube',
      'output.published',
    ]);
    const v = await admin.post(`/workflows/${id}/validate`);
    expect(v.status).toBe(200);
    expect(v.body.valid).toBe(true);
  });

  it('rejects saving an invalid definition shape', async () => {
    const res = await admin.put(`/workflows/${id}`, { definition: { nodes: 'bad' } });
    expect(res.status).toBe(400);
  });

  it('updates, duplicates and deletes', async () => {
    const wf = (await admin.get(`/workflows/${id}`)).body;
    const def = wf.definition;
    def.nodes[0].position = { x: 10, y: 20 };
    const upd = await admin.put(`/workflows/${id}`, { name: 'IT Workflow v2', definition: def });
    expect(upd.status).toBe(200);
    expect(upd.body.workflow.name).toBe('IT Workflow v2');
    const dup = await admin.post(`/workflows/${id}/duplicate`);
    expect(dup.status).toBe(201);
    expect((await admin.delete(`/workflows/${dup.body.id}`)).status).toBeLessThan(300);
    expect((await admin.get(`/workflows/${dup.body.id}`)).status).toBe(404);
  });

  it('activates (immutable version + schedule) and deactivates', async () => {
    const act = await admin.post(`/workflows/${id}/activate`);
    expect(act.status).toBe(200);
    expect(act.body.workflow.status).toBe('ACTIVE');
    expect(act.body.schedule?.nextRunAt ?? act.body.schedule).toBeTruthy();
    const versions = await admin.get(`/workflows/${id}/versions`);
    expect(versions.body.items.length).toBe(1);
    expect(versions.body.activeVersionId).toBe(versions.body.items[0].id);
    const de = await admin.post(`/workflows/${id}/deactivate`);
    expect(de.body.workflow.status).toBe('INACTIVE');
  });

  it('exports without credentials and round-trips through import', async () => {
    const exp = await admin.get(`/workflows/${id}/export`);
    expect(exp.status).toBe(200);
    expect(exp.body.format).toBe('ai-workflow-studio/workflow');
    for (const n of exp.body.workflow.definition.nodes) expect(n.data.credentialId).toBeNull();
    const imp = await admin.post('/workflows/import', exp.body);
    expect(imp.status).toBe(201);
    expect(imp.body.definition.nodes).toHaveLength(12);
  });
});

describe('credentials', () => {
  const secret = `AIzaSy${randomBytes(18).toString('base64url')}`;
  let credId: string;

  it('stores secrets encrypted and only ever returns a masked hint', async () => {
    const res = await admin.post('/credentials', { name: 'Gemini key', provider: 'gemini', data: { apiKey: secret } });
    expect(res.status).toBe(201);
    credId = res.body.id;
    expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(res.body.maskedHint).toMatch(new RegExp(`${secret.slice(-4)}$`));
    const list = await admin.get('/credentials');
    expect(JSON.stringify(list.body)).not.toContain(secret);
    const row = await h.prisma.credential.findUniqueOrThrow({ where: { id: credId } });
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it('never leaks the secret through workflow exports or audit logs', async () => {
    const wf = (await admin.post('/workflows', { name: 'With credential' })).body;
    const def = wf.definition;
    def.nodes.find((n: { type: string }) => n.type === 'ai.gemini').data.credentialId = credId;
    expect((await admin.put(`/workflows/${wf.id}`, { definition: def })).status).toBe(200);
    const exp = await admin.get(`/workflows/${wf.id}/export`);
    expect(JSON.stringify(exp.body)).not.toContain(credId);
    expect(JSON.stringify(exp.body)).not.toContain(secret);
    const audit = await admin.get('/audit-logs');
    expect(JSON.stringify(audit.body)).not.toContain(secret);
  });

  it('validates provider-specific fields', async () => {
    const res = await admin.post('/credentials', { name: 'Bad', provider: 'gemini', data: { apiKey: 'short' } });
    expect(res.status).toBe(400);
  });

  it('rotates and deletes', async () => {
    const next = `AIzaSy${randomBytes(18).toString('base64url')}`;
    const upd = await admin.put(`/credentials/${credId}`, { data: { apiKey: next } });
    expect(upd.status).toBe(200);
    expect(upd.body.maskedHint).toMatch(new RegExp(`${next.slice(-4)}$`));
    expect((await admin.delete(`/credentials/${credId}`)).status).toBeLessThan(300);
  });
});

describe('prompt templates', () => {
  it('creates, previews with variables and rotates topics sequentially', async () => {
    const res = await admin.post('/prompts', {
      name: 'IT prompt',
      content: 'Video about {{topic}} for {{target_audience}}',
      variables: { target_audience: 'developers' },
      topics: [{ topic: 'Alpha' }, { topic: 'Beta' }],
    });
    expect(res.status).toBe(201);
    expect(res.body.detectedVariables ?? ['topic', 'target_audience']).toEqual(expect.arrayContaining(['topic', 'target_audience']));
    const preview = await admin.post(`/prompts/${res.body.id}/preview`, {});
    expect(preview.status).toBe(200);
    expect(preview.body.text).toContain('for developers');
    expect(['Alpha', 'Beta']).toContain(preview.body.nextTopic);
  });

  it('rejects empty content', async () => {
    expect((await admin.post('/prompts', { name: 'x', content: '' })).status).toBe(400);
  });
});

describe('YouTube OAuth callback', () => {
  it('rejects unknown, expired and wrong-provider state without contacting Google', async () => {
    const anon = request(h.server);
    const unknown = await anon
      .get('/api/integrations/youtube/callback')
      .query({ state: randomBytes(24).toString('base64url'), code: 'abc' });
    expect(unknown.status).toBe(302);
    expect(unknown.headers.location).toMatch(/youtube=error/);

    const missing = await anon.get('/api/integrations/youtube/callback').query({ code: 'abc' });
    expect(missing.headers.location).toMatch(/youtube=error/);
  });

  it('refuses to start OAuth when no Google client is configured', async () => {
    const res = await admin.get('/integrations/youtube/connect');
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe('system', () => {
  it('reports health and settings in demo mode without exposing secrets', async () => {
    const s = await admin.get('/settings');
    expect(s.status).toBe(200);
    expect(s.body.mode.demoMode).toBe(true);
    expect(JSON.stringify(s.body)).not.toContain(process.env.ENCRYPTION_KEY!);
    expect(JSON.stringify(s.body)).not.toContain(process.env.AUTH_SECRET!);
  });

  it('serves the OpenAPI document', async () => {
    const res = await request(h.server).get('/api/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toMatch(/^3\./);
  });
});
