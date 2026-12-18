import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';
import { client, createHarness, registerAdmin, resetDatabase, waitFor, waitForExecution, type Client, type Harness } from './harness';

/**
 * Cancellation and recovery of executions whose node is stuck or whose worker is gone.
 *
 * Reproduces the incident of 2026-12-14: the database dropped two seconds after a YouTube upload session was
 * created, the in-process job died, and the YouTube node stayed RUNNING at 0% forever. Cancel only set a flag
 * that no live worker read, so the execution stayed "Running / Cancelling" and kept the workflow lock, which
 * blocked every scheduled run.
 *
 * Everything runs in demo mode; the YouTube upload is the simulated one (no network).
 */

let h: Harness;
let c: Client;
let handlers: Record<string, unknown>;

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  c = client(h.server);
  await registerAdmin(c);
  handlers = (await import('../../apps/api/src/engine/handlers/index')).NODE_HANDLERS as Record<string, unknown>;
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
const settings = { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 };

async function createWorkflow(name: string, definition: object): Promise<string> {
  const res = await c.post('/workflows', { name, template: 'blank', definition });
  if (res.status !== 201) throw new Error(`create failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

/** Make a node row look like its worker died `minutes` ago (no heartbeat since). */
async function ageNode(executionId: string, nodeId: string, minutes: number) {
  await h.prisma
    .$executeRaw`UPDATE "NodeExecution" SET "updatedAt" = ${minutesAgo(minutes)} WHERE "executionId" = ${executionId} AND "nodeId" = ${nodeId}`;
}

describe('cancelling a running node', () => {
  it('aborts the node at once (even if its work ignores the abort signal), ends CANCELLED and releases the lock', async () => {
    const original = handlers['logic.delay'];
    let sawAbort = false;
    // A node whose work never finishes on its own, like an HTTP request that never answers.
    handlers['logic.delay'] = async (ctx: { signal: AbortSignal }) => {
      ctx.signal.addEventListener('abort', () => (sawAbort = true), { once: true });
      return new Promise(() => undefined);
    };
    try {
      const id = await createWorkflow('Hung node', {
        nodes: [node('manual', 'trigger.manual', 0), node('wait', 'logic.delay', 300, { seconds: 3600 })],
        edges: [edge('manual', 'wait')],
        settings,
      });
      const exId = (await c.post(`/workflows/${id}/execute`, {})).body.execution.id as string;
      await waitFor(
        async () => await h.prisma.nodeExecution.findFirst({ where: { executionId: exId, nodeId: 'wait', status: 'RUNNING' } }),
        30_000,
        50,
      );
      expect(await h.prisma.executionLock.count({ where: { workflowId: id } })).toBe(1);

      const started = Date.now();
      expect((await c.post(`/executions/${exId}/cancel`)).status).toBe(200);
      const done = await waitForExecution(c, exId, ['CANCELLED', 'FAILED', 'SUCCESS'], 10_000);
      expect(done.status).toBe('CANCELLED');
      expect(Date.now() - started).toBeLessThan(2_500); // not waiting for the 3 s poll, the 2 h node timeout or a restart
      expect(sawAbort).toBe(true); // the handler's AbortSignal fired, so in-flight requests are aborted
      expect(done.nodes.find((n: { nodeId: string }) => n.nodeId === 'wait').status).toBe('CANCELLED');
      expect(await h.prisma.executionLock.count({ where: { workflowId: id } })).toBe(0);

      // The workflow is free again: a new run starts instead of being skipped as an overlap.
      handlers['logic.delay'] = original;
      await c.put(`/workflows/${id}`, {
        definition: {
          nodes: [node('manual', 'trigger.manual', 0), node('wait', 'logic.delay', 300, { seconds: 1 })],
          edges: [edge('manual', 'wait')],
          settings,
        },
      });
      const next = (await c.post(`/workflows/${id}/execute`, {})).body.execution.id as string;
      expect((await waitForExecution(c, next, ['SUCCESS', 'FAILED', 'SKIPPED'], 30_000)).status).toBe('SUCCESS');
    } finally {
      handlers['logic.delay'] = original;
    }
  });
});

describe('executions whose worker died during the YouTube upload', () => {
  /** Run the full demo pipeline, then rewind it to "YouTube node RUNNING, worker gone" like the incident. */
  async function stuckUpload(serverHasFile: boolean) {
    const created = (await c.post('/workflows', { name: `Stuck upload ${serverHasFile}` })).body;
    const def = created.definition;
    def.nodes.find((n: { id: string }) => n.id === 'prompt').data.config.durationSeconds = 10;
    def.nodes.find((n: { id: string }) => n.id === 'approval').data.config.requireApproval = false;
    expect((await c.put(`/workflows/${created.id}`, { definition: def })).status).toBe(200);
    const exId = (await c.post(`/workflows/${created.id}/execute`, {})).body.execution.id as string;
    expect((await waitForExecution(c, exId, ['SUCCESS', 'FAILED'], 170_000)).status).toBe('SUCCESS');

    const upload = await h.prisma.youTubeUpload.findFirstOrThrow({ where: { executionId: exId } });
    const total = Number(upload.totalBytes);
    const videoId = upload.youtubeVideoId!;
    const session = {
      simulated: true,
      serverComplete: serverHasFile,
      videoId,
      bytesReceived: serverHasFile ? total : Math.floor(total / 2),
    };
    await h.prisma.youTubeUpload.update({
      where: { id: upload.id },
      data: {
        uploadStatus: 'UPLOADING',
        youtubeVideoId: null,
        publicationStatus: 'NOT_PUBLISHED',
        uploadedAt: null,
        bytesUploaded: 0n,
        uploadSession: h.app.encryptor.encrypt(JSON.stringify(session), `upload:${upload.id}`),
      },
    });
    // "published" never ran; PENDING with attempt 1 makes its next job attempt 2 (the inline dispatcher of this
    // long-lived test process remembers the job id of attempt 1).
    await h.prisma.nodeExecution.updateMany({
      where: { executionId: exId, nodeId: 'published' },
      data: { status: 'PENDING', attempt: 1, completedAt: null },
    });
    await h.prisma.nodeExecution.updateMany({
      where: { executionId: exId, nodeId: 'youtube' },
      data: { status: 'RUNNING', attempt: 1, completedAt: null, progress: 0 },
    });
    await h.prisma.execution.update({ where: { id: exId }, data: { status: 'RUNNING', completedAt: null, duration: null } });
    await h.prisma.executionLock.create({
      data: { workflowId: created.id, executionId: exId, expiresAt: new Date(Date.now() + 3600_000) },
    });
    await ageNode(exId, 'youtube', 50); // stuck for 50 minutes, like the real execution
    return { exId, workflowId: created.id as string, uploadId: upload.id, videoId };
  }

  it('Cancel finishes an orphaned execution as CANCELLED, releases the lock, and a retry asks YouTube before uploading', async () => {
    const { exId, workflowId, uploadId, videoId } = await stuckUpload(true);

    const res = await c.post(`/executions/${exId}/cancel`);
    expect(res.status).toBe(200);
    expect(res.body.execution.status).toBe('CANCELLED'); // immediately, no live worker needed
    const ex = (await c.get(`/executions/${exId}`)).body;
    expect(ex.nodes.find((n: { nodeId: string }) => n.nodeId === 'youtube').status).toBe('CANCELLED');
    expect(await h.prisma.executionLock.count({ where: { workflowId } })).toBe(0);

    // The interrupted upload is UNCERTAIN (bytes may have reached YouTube) and its session is kept for reconciliation.
    const after = await h.prisma.youTubeUpload.findUniqueOrThrow({ where: { id: uploadId } });
    expect(after.uploadStatus).toBe('UNCERTAIN');
    expect(after.uploadSession).not.toBeNull();

    // Retry: the session says YouTube already has the whole file, so the existing video is recorded, nothing is re-sent.
    const retry = await c.post(`/executions/${exId}/retry`);
    const retryId = (retry.body.execution ?? retry.body).id as string;
    const done = await waitForExecution(c, retryId, ['SUCCESS', 'FAILED'], 60_000);
    expect(done.status).toBe('SUCCESS');
    const uploads = await h.prisma.youTubeUpload.findMany({ where: { generatedVideoId: after.generatedVideoId } });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.youtubeVideoId).toBe(videoId);
    expect(uploads[0]!.uploadStatus).toBe('UPLOADED');
    const yt = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'youtube');
    expect(yt.output.youtube.reusedExistingUpload).toBe(true);
    const logs = (await c.get(`/executions/${retryId}/logs`)).body.items as { message: string }[];
    expect(logs.some((l) => /reconciled/.test(l.message))).toBe(true);
  }, 300_000);

  it('after a backend restart, recovery resumes the stuck upload from its saved session (no second upload)', async () => {
    const { exId, uploadId, videoId } = await stuckUpload(false);

    // A freshly started backend: its runtime owns no running nodes.
    const { createRuntime } = await import('../../apps/api/src/bootstrap');
    const restarted = createRuntime(h.app);
    const r = await restarted.recover();
    expect(r.requeued).toBeGreaterThanOrEqual(1);

    const done = await waitForExecution(c, exId, ['SUCCESS', 'FAILED', 'CANCELLED'], 60_000);
    expect(done.status).toBe('SUCCESS');
    const yt = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'youtube');
    expect(yt.attempt).toBe(2);
    const row = await h.prisma.youTubeUpload.findUniqueOrThrow({ where: { id: uploadId } });
    expect(row.youtubeVideoId).toBe(videoId); // the same session finished, not a new upload
    expect(await h.prisma.youTubeUpload.count({ where: { generatedVideoId: row.generatedVideoId } })).toBe(1);
    const logs = (await c.get(`/executions/${exId}/logs`)).body.items as { message: string }[];
    expect(logs.some((l) => /Worker stopped responding — resuming \(attempt 2 of 4\)/.test(l.message))).toBe(true);
    expect(logs.some((l) => /Resuming simulated upload at byte/.test(l.message))).toBe(true);
  }, 300_000);

  it('a node that is still alive (fresh heartbeat) is not taken over by recovery', async () => {
    const { exId } = await stuckUpload(false);
    await h.prisma.$executeRaw`UPDATE "NodeExecution" SET "updatedAt" = now() WHERE "executionId" = ${exId} AND "nodeId" = 'youtube'`;
    const { createRuntime } = await import('../../apps/api/src/bootstrap');
    const r = await createRuntime(h.app).recover();
    expect(r.requeued).toBe(0);
    const node = await h.prisma.nodeExecution.findFirstOrThrow({ where: { executionId: exId, nodeId: 'youtube' } });
    expect(node.status).toBe('RUNNING');
    expect(node.attempt).toBe(1);
    // Clean up: the worker is (in this test) really gone, so let cancel close it.
    await ageNode(exId, 'youtube', 10);
    expect((await c.post(`/executions/${exId}/cancel`)).body.execution.status).toBe('CANCELLED');
  }, 300_000);
});

describe('scheduler recovery', () => {
  it('an orphaned run that exhausted its retries is failed by recovery, its lock released, and the next scheduled slot runs', async () => {
    const { fireScheduledRun } = await import('../../apps/api/src/scheduler/scheduler');
    const id = await createWorkflow('Scheduled recovery', {
      nodes: [
        node('schedule', 'trigger.schedule', 0, { mode: 'interval', interval: 10, intervalUnit: 'minutes' }),
        node('vars', 'util.set', 300, { values: { ok: 'yes' } }),
      ],
      edges: [edge('schedule', 'vars')],
      settings,
    });
    expect((await c.post(`/workflows/${id}/activate`)).status).toBe(200);
    // Slots are fired explicitly below; keep the background poller from firing a real one mid-test.
    await h.prisma.workflowSchedule.update({ where: { workflowId: id }, data: { enabled: false } });
    const slot = (m: number) => new Date(Math.floor(Date.now() / 600_000) * 600_000 - m * 600_000);

    // Slot 1 runs, then is rewound to "util.set RUNNING on its only attempt, worker gone for 5 minutes".
    await fireScheduledRun(h.app, h.runtime, id, slot(3));
    const first = await h.prisma.execution.findFirstOrThrow({ where: { workflowId: id }, orderBy: { createdAt: 'asc' } });
    await waitForExecution(c, first.id, ['SUCCESS']);
    await h.prisma.nodeExecution.updateMany({
      where: { executionId: first.id, nodeId: 'vars' },
      data: { status: 'RUNNING', completedAt: null },
    });
    await h.prisma.execution.update({ where: { id: first.id }, data: { status: 'RUNNING', completedAt: null } });
    await h.prisma.executionLock.create({ data: { workflowId: id, executionId: first.id, expiresAt: new Date(Date.now() + 3600_000) } });
    await ageNode(first.id, 'vars', 5);

    // While it holds the lock, scheduled runs are skipped (overlap policy "skip").
    await fireScheduledRun(h.app, h.runtime, id, slot(2));
    const skipped = await h.prisma.execution.findFirstOrThrow({ where: { workflowId: id, id: { not: first.id } } });
    expect((await waitForExecution(c, skipped.id, ['SKIPPED', 'SUCCESS', 'FAILED'])).status).toBe('SKIPPED');

    // Recovery (runs every minute and at startup): util.set allows 1 attempt, so the orphan fails instead of looping.
    const r = await h.runtime.recover();
    expect(r.timedOut).toBe(1);
    const failed = (await c.get(`/executions/${first.id}`)).body;
    expect(failed.status).toBe('FAILED');
    expect(failed.errorMessage).toMatch(/Worker stopped responding during attempt 1 of 1/);
    expect(await h.prisma.executionLock.count({ where: { workflowId: id } })).toBe(0);

    // The next slot runs normally.
    await fireScheduledRun(h.app, h.runtime, id, slot(1));
    const third = await h.prisma.execution.findFirstOrThrow({ where: { workflowId: id }, orderBy: { createdAt: 'desc' } });
    expect((await waitForExecution(c, third.id, ['SUCCESS', 'FAILED', 'SKIPPED'])).status).toBe('SUCCESS');
    await c.post(`/workflows/${id}/deactivate`);
  }, 120_000);
});
