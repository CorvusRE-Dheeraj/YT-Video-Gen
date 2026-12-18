import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyStudioConfig, defaultStudioConfig, readStudioConfig } from '@studio/node-registry';
import { client, createHarness, registerAdmin, resetDatabase, waitForExecution, type Client, type Harness } from './harness';

let h: Harness;
let c: Client;

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  c = client(h.server);
  await registerAdmin(c);
});

afterAll(async () => {
  await h?.close();
});

/** Demo-mode studio configuration: labelled demo media and voice, private upload without approval. */
const demoConfig = (overrides: Parameters<typeof defaultStudioConfig>[0] = {}) =>
  defaultStudioConfig({
    name: 'Studio demo',
    visualProvider: 'demo',
    voiceProvider: 'demo',
    requireApproval: false,
    durationSeconds: 15,
    ...overrides,
  });

describe('Create Video / Automation pages (existing API + additive list fields)', () => {
  it('creates a video workflow from the simplified form, generates it end to end in demo mode and reports stages', async () => {
    const created = await c.post('/workflows', { name: 'Studio demo', definition: applyStudioConfig(demoConfig()) });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect(readStudioConfig(created.body.definition, created.body.name)).toMatchObject({ visualProvider: 'demo', privacy: 'private' });

    const list = await c.get('/workflows?pageSize=100');
    const item = list.body.items.find((w: { id: string }) => w.id === id);
    expect(item).toMatchObject({ studio: true, hasSchedule: false, scheduleTrigger: null, publicUpload: false, status: 'DRAFT' });

    const ex = await c.post(`/workflows/${id}/execute`, { requestId: randomUUID() });
    expect(ex.status).toBe(202);
    const done = await waitForExecution(c, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status).toBe('SUCCESS');
    // The timeline reads these persisted node types.
    const types = new Set(done.nodes.map((n: { nodeType: string }) => n.nodeType));
    for (const t of ['trigger.manual', 'input.prompt', 'ai.gemini', 'video.generate', 'audio.voiceover', 'video.render', 'publish.youtube'])
      expect(types.has(t)).toBe(true);
    // Simulated upload: never a URL, id starts with demo_.
    expect(done.uploads[0]).toMatchObject({ isSimulated: true, youtubeUrl: null });
    expect(done.uploads[0].youtubeVideoId).toMatch(/^demo_/);

    const executions = await c.get(`/executions?workflowId=${id}`);
    expect(executions.body.items[0]).toMatchObject({ id: ex.body.execution.id, retryCount: 0, failedNodeType: null });
  }, 180_000);

  it('saves an automation paused, and only activates it on an explicit request', async () => {
    const cfg = demoConfig({
      name: 'Studio automation',
      schedule: { interval: 6, unit: 'hours', timezone: 'Europe/Berlin', startDate: null },
    });
    const created = await c.post('/workflows', { name: cfg.name, definition: applyStudioConfig(cfg) });
    const id = created.body.id as string;
    let item = (await c.get('/workflows?pageSize=100')).body.items.find((w: { id: string }) => w.id === id);
    expect(item).toMatchObject({
      status: 'DRAFT',
      hasSchedule: true,
      scheduleTrigger: { mode: 'interval', interval: 6, unit: 'hours', timezone: 'Europe/Berlin' },
    });
    expect(item.schedule?.enabled ?? false).toBe(false);

    expect((await c.post(`/workflows/${id}/activate`)).status).toBe(200);
    item = (await c.get('/workflows?pageSize=100')).body.items.find((w: { id: string }) => w.id === id);
    expect(item.status).toBe('ACTIVE');
    expect(item.schedule).toMatchObject({ enabled: true });
    expect(item.schedule.nextRunAt).toBeTruthy();

    expect((await c.post(`/workflows/${id}/deactivate`)).status).toBe(200);
    item = (await c.get('/workflows?pageSize=100')).body.items.find((w: { id: string }) => w.id === id);
    expect(item.status).toBe('INACTIVE');
  });

  it('edits an existing studio workflow in place (PUT) and flags public uploads', async () => {
    const created = await c.post('/workflows', { name: 'Edit me', definition: applyStudioConfig(demoConfig()) });
    const id = created.body.id as string;
    const next = applyStudioConfig(demoConfig({ name: 'Edited', topic: 'Ocean facts', privacy: 'public' }), created.body.definition);
    const saved = await c.put(`/workflows/${id}`, { name: 'Edited', definition: next });
    expect(saved.status).toBe(200);
    expect(saved.body.workflow.definition.nodes.map((n: { id: string }) => n.id)).toEqual(
      created.body.definition.nodes.map((n: { id: string }) => n.id),
    );
    expect(readStudioConfig(saved.body.workflow.definition, 'Edited')).toMatchObject({ topic: 'Ocean facts', privacy: 'public' });
    const item = (await c.get('/workflows?pageSize=100')).body.items.find((w: { id: string }) => w.id === id);
    expect(item).toMatchObject({ name: 'Edited', publicUpload: true });
  });

  it('reports the failed step and retries in the execution list', async () => {
    const created = await c.post('/workflows', {
      name: 'Fails',
      definition: applyStudioConfig(demoConfig({ publish: true })),
    });
    const id = created.body.id as string;
    // Make the demo YouTube node fail permanently (existing demo failure switch).
    const def = created.body.definition;
    const yt = def.nodes.find((n: { type: string }) => n.type === 'publish.youtube');
    yt.data.config.demoFailureMode = 'quota_exceeded';
    expect((await c.put(`/workflows/${id}`, { definition: def })).status).toBe(200);
    const ex = await c.post(`/workflows/${id}/execute`, { requestId: randomUUID() });
    const done = await waitForExecution(c, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status).toBe('FAILED');
    const row = (await c.get(`/executions?workflowId=${id}`)).body.items[0];
    expect(row.failedNodeType).toBe('publish.youtube');
    expect(typeof row.retryCount).toBe('number');
  }, 180_000);
});
