import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';
import { client, createHarness, registerAdmin, resetDatabase, waitFor, waitForExecution, type Client, type Harness } from './harness';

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

const node = (id: string, type: string, x: number, config: Record<string, unknown> = {}) => ({
  id,
  type,
  position: { x, y: 0 },
  data: { config: { ...defaultNodeConfig(type), ...config }, credentialId: null },
});
const edge = (s: string, t: string) => ({ id: `e-${s}-${t}`, source: s, target: t, sourceHandle: null, targetHandle: null });
const settings = { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 30 };

async function createWorkflow(name: string, definition: object): Promise<string> {
  const res = await c.post('/workflows', { name, template: 'blank', definition });
  if (res.status !== 201) throw new Error(`create failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

describe('lightweight executions', () => {
  it('runs a manual workflow end to end and records node outputs and logs', async () => {
    const id = await createWorkflow('Vars', {
      nodes: [
        node('manual', 'trigger.manual', 0),
        node('vars', 'util.set', 300, { values: { greeting: 'hello' } }),
        node('http', 'util.http', 600, { url: 'https://example.com/hook' }),
      ],
      edges: [edge('manual', 'vars'), edge('vars', 'http')],
      settings,
    });
    const ex = await c.post(`/workflows/${id}/execute`, {});
    expect(ex.status).toBe(202);
    const done = await waitForExecution(c, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status).toBe('SUCCESS');
    const byId = Object.fromEntries(done.nodes.map((n: { nodeId: string }) => [n.nodeId, n]));
    expect(byId.vars.output.vars).toEqual({ greeting: 'hello' });
    // Demo mode never sends real HTTP requests.
    expect(byId.http.output.http.simulated).toBe(true);
    const logs = await c.get(`/executions/${ex.body.execution.id}/logs`);
    expect(logs.body.items.some((l: { message: string }) => /DEMO MODE/.test(l.message))).toBe(true);
  });

  it('deduplicates double-submitted executions by requestId', async () => {
    const id = await createWorkflow('Dedupe', { nodes: [node('manual', 'trigger.manual', 0)], edges: [], settings });
    const requestId = randomUUID();
    const a = await c.post(`/workflows/${id}/execute`, { requestId });
    const b = await c.post(`/workflows/${id}/execute`, { requestId });
    expect(a.status).toBe(202);
    expect(b.status).toBe(200);
    expect(b.body.execution.id).toBe(a.body.execution.id);
  });

  it('refuses to execute an invalid workflow', async () => {
    const id = await createWorkflow('Invalid', {
      nodes: [node('manual', 'trigger.manual', 0), node('gemini', 'ai.gemini', 300)],
      edges: [edge('manual', 'gemini')],
      settings,
    });
    const ex = await c.post(`/workflows/${id}/execute`, {});
    expect(ex.status).toBe(400);
  });

  it('cancels a running execution and retries it from the checkpoint', async () => {
    const id = await createWorkflow('Cancel+Retry', {
      nodes: [
        node('manual', 'trigger.manual', 0),
        node('wait', 'logic.delay', 300, { seconds: 3 }),
        node('vars', 'util.set', 600, { values: { done: 'yes' } }),
      ],
      edges: [edge('manual', 'wait'), edge('wait', 'vars')],
      settings,
    });
    const ex = await c.post(`/workflows/${id}/execute`, {});
    const exId = ex.body.execution.id as string;
    await waitFor(
      async () => {
        const r = await c.get(`/executions/${exId}`);
        return r.body.nodes?.some((n: { nodeId: string; status: string }) => n.nodeId === 'wait' && n.status === 'RUNNING');
      },
      30_000,
      100,
    );
    const cancel = await c.post(`/executions/${exId}/cancel`);
    expect(cancel.status).toBe(200);
    const cancelled = await waitForExecution(c, exId, ['CANCELLED']);
    expect(cancelled.status).toBe('CANCELLED');

    const retry = await c.post(`/executions/${exId}/retry`);
    expect(retry.status).toBeLessThan(300);
    const retryId = (retry.body.execution ?? retry.body).id as string;
    expect(retryId).not.toBe(exId);
    const done = await waitForExecution(c, retryId, ['SUCCESS', 'FAILED'], 60_000);
    expect(done.status).toBe('SUCCESS');
    expect(done.triggerType).toBe('RETRY');
    const trigger = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'manual');
    expect(trigger.reusedFromId).toBeTruthy(); // checkpoint reused, not re-run
    expect(done.nodes.find((n: { nodeId: string }) => n.nodeId === 'vars').output.vars).toEqual({ done: 'yes' });
  });

  it('cannot retry a successful execution', async () => {
    const id = await createWorkflow('No retry', { nodes: [node('manual', 'trigger.manual', 0)], edges: [], settings });
    const ex = await c.post(`/workflows/${id}/execute`, {});
    await waitForExecution(c, ex.body.execution.id, ['SUCCESS']);
    expect((await c.post(`/executions/${ex.body.execution.id}/retry`)).status).toBeGreaterThanOrEqual(400);
  });
});

describe('full demo video pipeline (FFmpeg, simulated providers)', () => {
  it.each(['network_error', 'response_lost'] as const)(
    'renders, waits for approval, recovers from a simulated %s without a duplicate upload, and never presents a fake YouTube URL',
    async (failureMode) => {
      const created = (await c.post('/workflows', { name: 'Full pipeline' })).body;
      const def = created.definition;
      const cfg = (nodeId: string) => def.nodes.find((n: { id: string }) => n.id === nodeId).data.config;
      cfg('prompt').durationSeconds = 10;
      cfg('approval').requireApproval = true;
      cfg('youtube').demoFailureMode = failureMode;
      expect((await c.put(`/workflows/${created.id}`, { definition: def })).status).toBe(200);

      const ex = await c.post(`/workflows/${created.id}/execute`, {});
      expect(ex.status).toBe(202);
      const exId = ex.body.execution.id as string;

      const waiting = await waitForExecution(c, exId, ['WAITING_FOR_APPROVAL', 'FAILED', 'CANCELLED'], 170_000);
      expect(waiting.status).toBe('WAITING_FOR_APPROVAL');
      expect(waiting.video).toBeTruthy();
      expect(waiting.approvals.some((a: { status: string }) => a.status === 'PENDING')).toBe(true);

      // The rendered MP4 is served to the owner.
      const preview = await c.get(`/videos/${waiting.video.id}/preview`);
      expect(preview.status).toBeLessThan(300);
      expect(String(preview.headers['content-type'])).toMatch(/video\/mp4/);
      const download = await c.get(`/videos/${waiting.video.id}/download`);
      expect(download.status).toBe(200);
      expect(String(download.headers['content-disposition'])).toMatch(/attachment/);

      const approve = await c.post(`/videos/${waiting.video.id}/approve`, { comment: 'Looks good' });
      expect(approve.status).toBe(200);

      const done = await waitForExecution(c, exId, ['SUCCESS', 'FAILED'], 120_000);
      expect(done.status).toBe('SUCCESS');
      const yt = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'youtube');
      expect(yt.attempt).toBeGreaterThan(1); // the simulated failure was retried / reconciled

      // Exactly one upload record; the id is clearly simulated and no public URL is invented.
      expect(done.uploads).toHaveLength(1);
      const upload = done.uploads[0];
      expect(upload.youtubeVideoId).toMatch(/^demo_/);
      expect(upload.youtubeUrl).toBeNull();
      expect(upload.privacyStatus).toBe('private');
    },
    300_000,
  );
});

describe('dashboard video counts', () => {
  it('counts only completed renders everywhere and reports in-progress and failed renders separately', async () => {
    const before = (await c.get('/dashboard/summary')).body.summary;
    expect(before.videos.completed).toBe(before.totalVideos);

    // Two finished executions whose renders did not complete: one still rendering, one failed.
    const wf = await createWorkflow('Counts', { nodes: [node('manual', 'trigger.manual', 0)], edges: [], settings });
    const runs: string[] = [];
    for (let i = 0; i < 2; i++) {
      const ex = await c.post(`/workflows/${wf}/execute`, {});
      await waitForExecution(c, ex.body.execution.id, ['SUCCESS']);
      runs.push(ex.body.execution.id as string);
    }
    const base = {
      workflowId: wf,
      description: '',
      script: '',
      videoPath: 'x.mp4',
      duration: 0,
      resolution: '1280x720',
      aspectRatio: '16:9',
      fileSize: 0,
      isDemo: true,
    };
    await h.prisma.generatedVideo.create({ data: { ...base, executionId: runs[0]!, title: 'rendering', status: 'GENERATING' } });
    await h.prisma.generatedVideo.create({ data: { ...base, executionId: runs[1]!, title: 'failed', status: 'FAILED' } });

    const res = await c.get('/dashboard/summary').query({ tz: 'Asia/Kolkata' });
    expect(res.status).toBe(200);
    const s = res.body.summary;
    // The tile, its demo hint and the daily chart all use the "completed" definition.
    expect(s.totalVideos).toBe(before.totalVideos);
    expect(s.videos).toEqual({ completed: before.videos.completed, demo: before.videos.demo, generating: 1, failed: 1 });
    expect(s.videos.demo).toBeLessThanOrEqual(s.videos.completed);
    const trendVideos = res.body.trend.reduce((n: number, d: { videos: number }) => n + d.videos, 0);
    expect(trendVideos).toBe(s.videos.completed);
    expect(res.body.trend).toHaveLength(14);

    // The video library lists every row, including the in-progress and failed ones.
    const list = await c.get('/videos').query({ pageSize: 100 });
    expect(list.body.total).toBe(s.videos.completed + s.videos.generating + s.videos.failed);

    // An invalid time zone falls back to UTC instead of erroring.
    expect((await c.get('/dashboard/summary').query({ tz: "x'; select 1;--" })).status).toBe(200);
  });
});
