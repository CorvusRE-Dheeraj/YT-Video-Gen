import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';
import { DemoContentProvider } from '@studio/provider-adapters';
import { geminiTestHooks } from '../../apps/api/src/engine/handlers/ai';
import { client, createHarness, registerAdmin, resetDatabase, waitFor, waitForExecution, type Client, type Harness } from './harness';

/**
 * Gemini busy handling (HTTP 503 "high demand", 429, network errors) through the real adapter and the real
 * @google/genai SDK: every request to generativelanguage.googleapis.com is answered by a stubbed fetch with
 * responses shaped like Google's, so nothing leaves the machine and no tokens are used.
 */

let h: Harness;
let c: Client;
let credId: string;

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  c = client(h.server);
  await registerAdmin(c);
  const gem = await c.post('/credentials', { name: 'Gemini (fake)', provider: 'gemini', data: { apiKey: 'fake-gemini-key-not-used' } });
  expect(gem.status, JSON.stringify(gem.body)).toBe(201);
  credId = gem.body.id as string;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await h?.close();
});

beforeEach(async () => {
  geminiTestHooks.random = () => 0.5; // no jitter: quick retries are exactly 30 s, 60 s …
  await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'gemini-models' } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete geminiTestHooks.random;
});

const API = 'https://generativelanguage.googleapis.com/';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const urlOf = (input: string | URL | Request) => new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

const HIGH_DEMAND = json(
  {
    error: {
      code: 503,
      message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
      status: 'UNAVAILABLE',
    },
  },
  503,
);
const rateLimited = (quotaId: string, retryDelay: string) =>
  json(
    {
      error: {
        code: 429,
        message: 'You exceeded your current quota, please check your plan and billing details.',
        status: 'RESOURCE_EXHAUSTED',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generate_content_requests', quotaId }] },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
        ],
      },
    },
    429,
  );

type Answer = 'ok' | '503' | '500' | '504' | 'network' | '429' | '429-day' | '404';

/** Models this (fake) key can use, as models.list would report them. */
const KEY_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-neon', 'text-embedding-005'];

async function scriptJson(): Promise<string> {
  const r = await new DemoContentProvider({ latencyMs: 0 }).generate({
    model: 'x',
    systemInstruction: '',
    prompt: '',
    temperature: 0,
    maxOutputTokens: 1000,
    timeoutMs: 1000,
    brief: {
      topic: 'ocean waves',
      language: 'en-US',
      durationSeconds: 20,
      aspectRatio: '16:9',
      brandName: '',
      callToAction: '',
      targetAudience: '',
    },
  });
  return JSON.stringify({ ...r.content, title: 'Ocean waves explained', description: 'A short video about ocean waves.' });
}

/** Stub Gemini: `answer(model, n)` decides the n-th (1-based) generateContent answer for that model. */
function stubGemini(answer: (model: string, n: number) => Answer) {
  const calls = { list: 0, generate: [] as string[], byModel: new Map<string, number>() };
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = urlOf(input);
    if (!url.href.startsWith(API)) throw new Error(`unexpected request to ${url.hostname}`);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'GET' && /\/models$/.test(url.pathname)) {
      calls.list++;
      return json({
        models: KEY_MODELS.map((id) => ({
          name: `models/${id}`,
          displayName: id,
          inputTokenLimit: 1_000_000,
          outputTokenLimit: 65_536,
          supportedGenerationMethods: id.startsWith('text-embedding') ? ['embedContent'] : ['generateContent', 'countTokens'],
        })),
      });
    }
    const m = /\/models\/([^/:]+):generateContent$/.exec(url.pathname);
    if (method === 'POST' && m) {
      const model = m[1]!;
      const n = (calls.byModel.get(model) ?? 0) + 1;
      calls.byModel.set(model, n);
      calls.generate.push(model);
      const a = answer(model, n);
      if (a === 'network')
        throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
      if (a === '503') return HIGH_DEMAND.clone();
      if (a === '500') return json({ error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } }, 500);
      if (a === '504')
        return json(
          { error: { code: 504, message: 'Deadline expired before operation could complete.', status: 'DEADLINE_EXCEEDED' } },
          504,
        );
      if (a === '429') return rateLimited('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '95s');
      if (a === '429-day') return rateLimited('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '3600s');
      if (a === '404') return json({ error: { code: 404, message: `models/${model} is not found`, status: 'NOT_FOUND' } }, 404);
      return json({
        candidates: [{ content: { role: 'model', parts: [{ text: await scriptJson() }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 480 },
      });
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const node = (id: string, type: string, config: Record<string, unknown> = {}, credentialId: string | null = null) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data: { config: { ...defaultNodeConfig(type), ...config }, credentialId },
});
const edge = (s: string, t: string) => ({ id: `e-${s}-${t}`, source: s, target: t, sourceHandle: null, targetHandle: null });

async function createWorkflow(name: string, gemini: Record<string, unknown> = {}): Promise<string> {
  const wf = await c.post('/workflows', {
    name,
    template: 'blank',
    definition: {
      nodes: [
        node('start', 'trigger.manual'),
        node('prompt', 'input.prompt', { durationSeconds: 20, topic: 'ocean waves', prompt: 'Write a short video about {{topic}}.' }),
        node(
          'gemini',
          'ai.gemini',
          { model: 'gemini-3.8-flash', fallbackModels: ['gemini-4-hydrogen', 'gemini-3.6-flash'], ...gemini },
          credId,
        ),
        node('after', 'util.set', {}),
      ],
      edges: [edge('start', 'prompt'), edge('prompt', 'gemini'), edge('gemini', 'after')],
      settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
    },
  });
  expect(wf.status, JSON.stringify(wf.body)).toBe(201);
  return wf.body.id as string;
}

async function execute(wfId: string): Promise<string> {
  const r = await c.post(`/workflows/${wfId}/execute`, {});
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body.execution.id as string;
}

async function logsOf(id: string): Promise<string[]> {
  const logs = await c.get(`/executions/${id}/logs?pageSize=300`);
  return (logs.body.items ?? []).map((l: { message: string }) => l.message);
}

type NodeRow = { nodeId: string; status: string; attempt: number; statusDetail: string | null; retryAt: string | null; output: any };
const geminiOf = (e: { nodes?: NodeRow[] }) => e.nodes?.find((n) => n.nodeId === 'gemini') as NodeRow;

/** Wait until the Gemini node sits in a persisted delayed retry. */
async function waitForDelayedRetry(id: string) {
  return waitFor(
    async () => {
      const e = (await c.get(`/executions/${id}`)).body;
      if (['FAILED', 'SUCCESS', 'CANCELLED'].includes(e.status)) throw new Error(`ended early: ${e.status} ${e.errorMessage}`);
      const g = geminiOf(e);
      return g?.status === 'PENDING' && g.retryAt ? e : null;
    },
    60_000,
    100,
  );
}

/** Simulate the wait being over after a restart: the in-process timer is gone, recovery picks the retry up. */
async function makeRetryDue(id: string) {
  await h.prisma.nodeExecution.updateMany({
    where: { executionId: id, nodeId: 'gemini' },
    data: { retryAt: new Date(Date.now() - 60_000) },
  });
  expect((await h.runtime.recover()).requeued).toBeGreaterThanOrEqual(1);
}

async function inRealMode(fn: () => Promise<void>) {
  expect((await c.put('/settings/mode', { demoMode: false, demoFailureRate: 0 })).status).toBe(200);
  try {
    await fn();
  } finally {
    await c.put('/settings/mode', { demoMode: true, demoFailureRate: 0 });
  }
}

describe('Gemini model discovery', () => {
  it('lists the text models of a saved key, marks verified free-tier ones and caches the answer', async () => {
    const calls = stubGemini(() => 'ok');
    const before = await c.post('/integrations/gemini/models', { credentialId: credId });
    expect(before.body).toMatchObject({ ok: true, discovery: null });
    expect(calls.list).toBe(0); // reading the cache makes no request

    const r = await c.post('/integrations/gemini/models', { credentialId: credId, refresh: true });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const models = r.body.discovery.models as { id: string; freeTier: boolean }[];
    expect(models.map((m) => m.id).sort()).toEqual(['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-neon']);
    expect(models.find((m) => m.id === 'gemini-4-neon')?.freeTier).toBe(false);
    expect(models.find((m) => m.id === 'gemini-3.6-flash')?.freeTier).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('fake-gemini-key');

    const cached = await c.post('/integrations/gemini/models', { credentialId: credId });
    expect(cached.body.discovery).toMatchObject({ cached: true });
    expect(calls.list).toBe(1);
  });

  it('rejects a workflow whose fallback list contains a paid-only model', async () => {
    const wfId = await createWorkflow('Gemini paid fallback check');
    const r = await c.post(`/workflows/${wfId}/validate`, {
      nodes: [
        node('start', 'trigger.manual'),
        node('prompt', 'input.prompt', { topic: 'x' }),
        node('gemini', 'ai.gemini', { fallbackModels: ['gemini-4-carbon'] }, credId),
      ],
      edges: [edge('start', 'prompt'), edge('prompt', 'gemini')],
      settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
    });
    const issues = (r.body.issues ?? r.body.validation?.issues ?? []) as { code: string; message: string }[];
    expect(
      issues.some((i) => i.code === 'INVALID_CONFIG' && /verified free-tier access/.test(i.message)),
      JSON.stringify(r.body),
    ).toBe(true);
  });
});

describe('Gemini busy handling (simulated HTTP 503 / 429 / network errors)', () => {
  it('switches to a free-tier fallback model in the same attempt when the primary answers 503', async () => {
    const wfId = await createWorkflow('Gemini 503 → fallback');
    const calls = stubGemini((model) => (model === 'gemini-3.8-flash' ? '503' : 'ok'));
    await inRealMode(async () => {
      const id = await execute(wfId);
      const done = await waitForExecution(c, id, ['SUCCESS', 'FAILED'], 60_000);
      const logs = await logsOf(id);
      expect(done.status, JSON.stringify(logs)).toBe('SUCCESS');
      const g = geminiOf(done);
      expect(g).toMatchObject({ status: 'SUCCESS', attempt: 1, statusDetail: 'using_fallback', retryAt: null });
      expect(g.output.ai).toMatchObject({
        model: 'gemini-3.6-flash',
        primaryModel: 'gemini-3.8-flash',
        fallbackUsed: true,
        simulated: false,
      });
      // gemini-4-hydrogen is a configured fallback but not available to this key: skipped without a request.
      expect(calls.generate).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash']);
      expect(calls.list).toBe(1);
      expect(logs.some((m) => /not available to this API key, skipped: gemini-4-hydrogen/.test(m))).toBe(true);
      expect(logs.some((m) => /HTTP 503 UNAVAILABLE — This model is currently experiencing high demand/.test(m))).toBe(true);
      expect(logs.some((m) => /using gemini-3\.6-flash \(fallback for gemini-3\.8-flash\)/.test(m))).toBe(true);
      expect(await h.prisma.apiUsage.count({ where: { executionId: id, provider: 'gemini' } })).toBe(1);
      expect(JSON.stringify(logs)).not.toContain('fake-gemini-key');
    });
  }, 90_000);

  it('retries after ~30 s when every model is unavailable, persists the wait and resumes after a restart without a second script', async () => {
    const wfId = await createWorkflow('Gemini all busy → retry');
    let healthy = false;
    const calls = stubGemini((model) => (healthy ? 'ok' : model === 'gemini-3.8-flash' ? '503' : 'network'));
    await inRealMode(async () => {
      const id = await execute(wfId);
      const waiting = await waitForDelayedRetry(id);
      const g = geminiOf(waiting);
      expect(g).toMatchObject({ attempt: 1, statusDetail: 'retrying' });
      const waitS = (new Date(g.retryAt!).getTime() - Date.now()) / 1000;
      expect(waitS).toBeGreaterThan(25);
      expect(waitS).toBeLessThanOrEqual(30.5);
      // Persisted in PostgreSQL (survives a restart) and the workflow lock is held: no overlapping run.
      const row = await h.prisma.nodeExecution.findFirstOrThrow({ where: { executionId: id, nodeId: 'gemini' } });
      expect(row).toMatchObject({ status: 'PENDING', statusDetail: 'retrying', errorKind: 'provider' });
      expect(row.retryAt).toBeInstanceOf(Date);
      expect((await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } }))?.executionId).toBe(id);
      expect(calls.generate).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash']);
      const logs = await logsOf(id);
      expect(
        logs.some((m) =>
          /All 2 Gemini models are unavailable \(gemini-3\.8-flash: HTTP 503, gemini-3\.6-flash: network\); retrying in 30 s/.test(m),
        ),
      ).toBe(true);
      // Recovery does not cut the wait short.
      await h.runtime.recover();
      await new Promise((r) => setTimeout(r, 300));
      expect(geminiOf((await c.get(`/executions/${id}`)).body)).toMatchObject({ status: 'PENDING', attempt: 1 });

      healthy = true;
      await makeRetryDue(id);
      const done = await waitForExecution(c, id, ['SUCCESS', 'FAILED'], 60_000);
      expect(done.status, JSON.stringify(await logsOf(id))).toBe('SUCCESS');
      expect(geminiOf(done)).toMatchObject({ status: 'SUCCESS', attempt: 2, statusDetail: null, retryAt: null });
      expect(geminiOf(done).output.ai).toMatchObject({ model: 'gemini-3.8-flash', fallbackUsed: false, attempt: 2 });
      // Exactly one script was generated and charged; the lock is released.
      expect(await h.prisma.apiUsage.count({ where: { executionId: id, provider: 'gemini' } })).toBe(1);
      expect(calls.generate.filter((m) => m === 'gemini-3.8-flash')).toHaveLength(2);
      expect(await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } })).toBeNull();
      // The in-process timer of the first wait fires later as a stale job and is ignored (no duplicate attempt).
    });
  }, 120_000);

  it('honours Retry-After (RetryInfo) when Google asks for a longer wait', async () => {
    const wfId = await createWorkflow('Gemini 429 Retry-After', { fallbackModels: [] });
    const calls = stubGemini(() => '429');
    await inRealMode(async () => {
      const id = await execute(wfId);
      const g = geminiOf(await waitForDelayedRetry(id));
      const waitS = (new Date(g.retryAt!).getTime() - Date.now()) / 1000;
      expect(waitS).toBeGreaterThan(90);
      expect(waitS).toBeLessThanOrEqual(95.5);
      expect(g.statusDetail).toBe('retrying');
      expect(calls.generate).toEqual(['gemini-3.8-flash']);
      expect(calls.list).toBe(0); // no fallbacks configured: no model listing needed
      expect((await c.post(`/executions/${id}/cancel`)).status).toBe(200);
      await waitForExecution(c, id, ['CANCELLED'], 30_000);
      expect(await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } })).toBeNull();
    });
  }, 90_000);

  it('defers 15 minutes (Waiting for provider) after the quick retries, then resumes automatically', async () => {
    const wfId = await createWorkflow('Gemini deferred', { maxRetries: 0, deferMinutes: 15, maxWaitMinutes: 60 });
    let healthy = false;
    stubGemini(() => (healthy ? 'ok' : '503'));
    await inRealMode(async () => {
      const id = await execute(wfId);
      const waiting = await waitFor(
        async () => {
          const e = (await c.get(`/executions/${id}`)).body;
          if (['FAILED', 'SUCCESS', 'CANCELLED'].includes(e.status)) throw new Error(`ended early: ${e.status} ${e.errorMessage}`);
          return e.status === 'WAITING_FOR_PROVIDER' && geminiOf(e)?.retryAt ? e : null;
        },
        60_000,
        100,
      );
      const g = geminiOf(waiting);
      expect(g).toMatchObject({ status: 'PENDING', attempt: 1, statusDetail: 'waiting_for_provider' });
      const waitMin = (new Date(g.retryAt!).getTime() - Date.now()) / 60_000;
      expect(waitMin).toBeGreaterThan(14.5);
      expect(waitMin).toBeLessThanOrEqual(15.01);
      expect((await logsOf(id)).some((m) => /deferring in 15 min/.test(m))).toBe(true);
      expect((await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } }))?.executionId).toBe(id);

      healthy = true;
      await makeRetryDue(id);
      const done = await waitForExecution(c, id, ['SUCCESS', 'FAILED'], 60_000);
      expect(done.status, JSON.stringify(await logsOf(id))).toBe('SUCCESS');
      expect(geminiOf(done)).toMatchObject({ status: 'SUCCESS', attempt: 2 });
      expect(done.nodes.find((n: NodeRow) => n.nodeId === 'after').status).toBe('SUCCESS');
    });
  }, 120_000);

  it('fails clearly once the maximum waiting time is used up, and releases the lock', async () => {
    const wfId = await createWorkflow('Gemini gives up', { fallbackModels: ['gemini-3.6-flash'], maxRetries: 1, maxWaitMinutes: 1 });
    const calls = stubGemini((_m, n) => (n % 2 ? '500' : '504'));
    await inRealMode(async () => {
      const id = await execute(wfId);
      await waitForDelayedRetry(id);
      await makeRetryDue(id);
      const done = await waitForExecution(c, id, ['SUCCESS', 'FAILED'], 60_000);
      expect(done.status).toBe('FAILED');
      const g = geminiOf(done);
      expect(g).toMatchObject({ status: 'FAILED', attempt: 2, retryAt: null, statusDetail: null });
      expect(done.errorMessage).toMatch(/Gemini stayed unavailable for about 30 s after 2 attempt\(s\)/);
      expect(calls.generate).toHaveLength(4); // 2 attempts × (primary + 1 fallback)
      expect(await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } })).toBeNull();
      expect(await h.prisma.apiUsage.count({ where: { executionId: id } })).toBe(0);
    });
  }, 90_000);

  it('does not wait when every model has used its daily quota (waiting minutes would not help)', async () => {
    const wfId = await createWorkflow('Gemini daily quota', { fallbackModels: ['gemini-3.6-flash'] });
    stubGemini(() => '429-day');
    await inRealMode(async () => {
      const id = await execute(wfId);
      const done = await waitForExecution(c, id, ['SUCCESS', 'FAILED'], 60_000);
      expect(done.status).toBe('FAILED');
      expect(geminiOf(done)).toMatchObject({ attempt: 1, retryAt: null });
      expect(done.errorMessage).toMatch(/all models failed: gemini-3\.8-flash: HTTP 429, gemini-3\.6-flash: HTTP 429/);
    });
  }, 90_000);

  it('respects the configured daily request limit before calling Gemini', async () => {
    await h.prisma.apiUsage.create({
      data: { provider: 'gemini', operation: 'generateContent (gemini-3.8-flash)', requests: 1, isDemo: false },
    });
    const wfId = await createWorkflow('Gemini daily limit', { maxRequestsPerDay: 1 });
    const calls = stubGemini(() => 'ok');
    await inRealMode(async () => {
      const id = await execute(wfId);
      const done = await waitForExecution(c, id, ['SUCCESS', 'FAILED'], 60_000);
      expect(done.status).toBe('FAILED');
      expect(done.errorMessage).toMatch(/Daily Gemini request limit reached/);
      expect(calls.generate).toHaveLength(0);
    });
  }, 90_000);

  it('makes no Gemini request in demo mode', async () => {
    const wfId = await createWorkflow('Gemini demo');
    const calls = stubGemini(() => '503');
    const id = await execute(wfId);
    const done = await waitForExecution(c, id, ['SUCCESS', 'FAILED'], 60_000);
    expect(done.status).toBe('SUCCESS');
    expect(geminiOf(done).output.ai.simulated).toBe(true);
    expect(calls.generate).toHaveLength(0);
    expect(calls.list).toBe(0);
  }, 90_000);
});
