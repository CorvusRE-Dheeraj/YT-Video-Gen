import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';
import { client, createHarness, registerAdmin, resetDatabase, waitFor, waitForExecution, type Client, type Harness } from './harness';

/**
 * Pixabay integration. Every Pixabay request is answered by a stubbed fetch:
 * nothing leaves the machine and no API key is real.
 */

const PIXABAY_KEY = '12345678-abcdef0123456789abcdef01';

let h: Harness;
let c: Client;
let media: { dir: string; video: Buffer; image: Buffer };

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  c = client(h.server);
  await registerAdmin(c);
  // Real media files for the stubbed CDN, created locally with FFmpeg.
  const { runFfmpeg } = await import('../../apps/api/src/media/ffmpeg');
  const dir = await mkdtemp(path.join(tmpdir(), 'pixabay-media-'));
  await runFfmpeg(
    ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=4', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', 'v.mp4'],
    {
      cwd: dir,
      timeoutMs: 120_000,
    },
  );
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=steelblue:s=1920x1080', '-frames:v', '1', 'i.jpg'], { cwd: dir, timeoutMs: 60_000 });
  media = { dir, video: await readFile(path.join(dir, 'v.mp4')), image: await readFile(path.join(dir, 'i.jpg')) };
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (media) await rm(media.dir, { recursive: true, force: true });
  await h?.close();
});

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '98', 'x-ratelimit-reset': '55' },
  });

describe('Pixabay credentials', () => {
  it('stores the key encrypted, never returns it, and tests it with one request', async () => {
    const bad = await c.post('/credentials', { name: 'Bad', provider: 'pixabay', data: { apiKey: 'not a key!' } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toContain('not a key!');

    const created = await c.post('/credentials', { name: 'Pixabay', provider: 'pixabay', data: { apiKey: PIXABAY_KEY } });
    expect(created.status).toBe(201);
    expect(created.body.maskedHint).toMatch(/••••/);
    const list = await c.get('/credentials');
    const row = await h.prisma.credential.findUniqueOrThrow({ where: { id: created.body.id } });
    for (const text of [JSON.stringify(created.body), JSON.stringify(list.body), row.encryptedData, row.maskedHint])
      expect(text).not.toContain(PIXABAY_KEY);

    // Integrations page lists Pixabay with the saved credential.
    const integrations = await c.get('/integrations');
    const item = integrations.body.items.find((i: { id: string }) => i.id === 'pixabay');
    expect(item).toMatchObject({ credentialProvider: 'pixabay', status: 'untested' });
    expect(item.credentials).toHaveLength(1);

    // Invalid key → clear failure, key not echoed.
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(`[ERROR 400] Invalid or missing API key ${PIXABAY_KEY}`, { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    const failed = await c.post(`/credentials/${created.body.id}/test`);
    expect(failed.body.ok).toBe(false);
    expect(failed.body.message).toMatch(/rejected/);
    expect(failed.body.message).not.toContain(PIXABAY_KEY);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.origin + url.pathname).toBe('https://pixabay.com/api/');

    fetchMock.mockResolvedValue(json({ total: 1, totalHits: 1, hits: [] }));
    const ok = await c.post(`/credentials/${created.body.id}/test`);
    expect(ok.body).toMatchObject({ ok: true });
    expect(ok.body.message).toMatch(/Connected to Pixabay/);

    // Edit (rename, keep secret) and delete.
    expect((await c.put(`/credentials/${created.body.id}`, { name: 'Pixabay renamed' })).status).toBe(200);
    const audit = await h.prisma.auditLog.findMany();
    expect(JSON.stringify(audit)).not.toContain(PIXABAY_KEY);
    expect((await c.delete(`/credentials/${created.body.id}`)).status).toBe(204);
  });
});

describe('Pixabay automated-use policy', () => {
  it('blocks scheduled and webhook runs until an admin records permission', async () => {
    const { assertPixabayRunAllowed } = await import('../../apps/api/src/engine/handlers/video');
    const ctx = (type: string) => ({ app: h.app, trigger: { type, input: {} }, log: async () => undefined }) as never;

    const settings = await c.get('/settings');
    expect(settings.body.providerPolicy).toEqual({ pixabayAutomatedUse: false, pixabayPermissionReference: '' });
    await expect(assertPixabayRunAllowed(ctx('MANUAL'))).resolves.toBeUndefined();
    await expect(assertPixabayRunAllowed(ctx('RETRY'))).resolves.toBeUndefined();
    for (const t of ['SCHEDULE', 'WEBHOOK']) {
      await expect(assertPixabayRunAllowed(ctx(t))).rejects.toMatchObject({ kind: 'permission' });
    }

    // Enabling requires a reference to the permission.
    const missing = await c.put('/settings/provider-policy', { pixabayAutomatedUse: true, pixabayPermissionReference: '' });
    expect(missing.status).toBe(400);
    const enabled = await c.put('/settings/provider-policy', {
      pixabayAutomatedUse: true,
      pixabayPermissionReference: 'Email from Pixabay, 2026-12-01',
    });
    expect(enabled.status).toBe(200);
    await expect(assertPixabayRunAllowed(ctx('SCHEDULE'))).resolves.toBeUndefined();
    const logs = await h.prisma.auditLog.findMany({ where: { action: 'settings.provider_policy' } });
    expect(logs).toHaveLength(1);

    expect((await c.put('/settings/provider-policy', { pixabayAutomatedUse: false, pixabayPermissionReference: '' })).status).toBe(200);
    await expect(assertPixabayRunAllowed(ctx('WEBHOOK'))).rejects.toMatchObject({ kind: 'permission' });
  });
});

describe('Pixabay footage in the render pipeline (real-mode code path, stubbed network)', () => {
  it('finds footage from Gemini scene descriptions, falls back to photos, caches requests and renders with FFmpeg', async () => {
    const gem = await c.post('/credentials', { name: 'Gemini (unused)', provider: 'gemini', data: { apiKey: 'fake-gemini-key-not-used' } });
    const pix = await c.post('/credentials', { name: 'Pixabay', provider: 'pixabay', data: { apiKey: PIXABAY_KEY } });
    const node = (id: string, type: string, config: Record<string, unknown> = {}, credentialId: string | null = null) => ({
      id,
      type,
      position: { x: 0, y: 0 },
      data: { config: { ...defaultNodeConfig(type), ...config }, credentialId },
    });
    const edge = (s: string, t: string) => ({ id: `e-${s}-${t}`, source: s, target: t, sourceHandle: null, targetHandle: null });
    const wf = await c.post('/workflows', {
      name: 'Pixabay pipeline',
      template: 'blank',
      definition: {
        nodes: [
          node('manual', 'trigger.manual'),
          node('prompt', 'input.prompt', {
            durationSeconds: 10,
            topic: 'How solar panels turn sunlight into electricity',
            prompt: 'Write a short explainer video about {{topic}}.',
          }),
          node('gemini', 'ai.gemini', {}, gem.body.id),
          node('wait', 'logic.delay', { seconds: 3 }),
          node('video', 'video.generate', { provider: 'pixabay_video', resolution: '720p' }, pix.body.id),
          node('render', 'video.render', { requireAudio: false }),
        ],
        edges: [edge('manual', 'prompt'), edge('prompt', 'gemini'), edge('gemini', 'wait'), edge('wait', 'video'), edge('video', 'render')],
        settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 30 },
      },
    });
    expect(wf.status).toBe(201);

    // 1) Demo run (Gemini simulated offline), cancelled while waiting so its content becomes a checkpoint.
    const first = await c.post(`/workflows/${wf.body.id}/execute`, {});
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    const firstId = first.body.execution.id as string;
    await waitFor(
      async () => {
        const e = (await c.get(`/executions/${firstId}`)).body;
        if (['FAILED', 'SUCCESS', 'CANCELLED'].includes(e.status)) {
          const logs = await c.get(`/executions/${firstId}/logs?pageSize=100`);
          throw new Error(
            `demo run ended early (${e.status}): ${JSON.stringify(logs.body.items?.map((l: { message: string }) => l.message))}`,
          );
        }
        return e.nodes?.some((n: { nodeId: string; status: string }) => n.nodeId === 'wait' && n.status === 'RUNNING');
      },
      60_000,
      100,
    );
    await c.post(`/executions/${firstId}/cancel`);
    await waitForExecution(c, firstId, ['CANCELLED']);

    // 2) Real mode + stubbed Pixabay. The first video search finds a clip; later video searches find
    //    nothing, so those scenes use photos.
    const apiCalls: string[] = [];
    let videoSearches = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === 'pixabay.com' && url.pathname === '/api/videos/') {
        apiCalls.push(`videos:${url.searchParams.get('q')}`);
        videoSearches++;
        const hits =
          videoSearches === 1
            ? [
                {
                  id: 101,
                  pageURL: 'https://pixabay.com/videos/id-101/',
                  duration: 4,
                  user: 'Clipmaker',
                  user_id: 5,
                  videos: {
                    large: { url: '', width: 0, height: 0, size: 0 },
                    medium: { url: 'https://cdn.pixabay.com/video/101_medium.mp4', width: 1280, height: 720, size: media.video.length },
                    small: { url: 'https://cdn.pixabay.com/video/101_small.mp4', width: 960, height: 540, size: 1 },
                    tiny: { url: 'https://cdn.pixabay.com/video/101_tiny.mp4', width: 640, height: 360, size: 1 },
                  },
                },
              ]
            : [];
        return json({ total: hits.length, totalHits: hits.length, hits });
      }
      if (url.hostname === 'pixabay.com' && url.pathname === '/api/') {
        apiCalls.push(`images:${url.searchParams.get('q')}`);
        return json({
          total: 1,
          totalHits: 1,
          hits: [
            {
              id: 202,
              pageURL: 'https://pixabay.com/photos/id-202/',
              largeImageURL: 'https://pixabay.com/get/202_1280.jpg',
              imageWidth: 1920,
              imageHeight: 1080,
              user: 'Photographer',
              user_id: 6,
            },
          ],
        });
      }
      if (url.href === 'https://cdn.pixabay.com/video/101_medium.mp4') {
        return new Response(new Uint8Array(media.video), {
          headers: { 'content-type': 'video/mp4', 'content-length': String(media.video.length) },
        });
      }
      if (url.href === 'https://pixabay.com/get/202_1280.jpg') {
        return new Response(new Uint8Array(media.image), { headers: { 'content-type': 'image/jpeg' } });
      }
      throw new Error(`unexpected request to ${url.hostname}${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect((await c.put('/settings/mode', { demoMode: false, demoFailureRate: 0 })).status).toBe(200);
    try {
      const retry = await c.post(`/executions/${firstId}/retry`);
      expect(retry.status).toBeLessThan(300);
      const runId = (retry.body.execution ?? retry.body).id as string;
      const done = await waitForExecution(c, runId, ['SUCCESS', 'FAILED'], 170_000);
      const logs = await c.get(`/executions/${runId}/logs?pageSize=200`);
      expect(done.status, JSON.stringify(logs.body.items?.map((l: { message: string }) => l.message))).toBe('SUCCESS');
      expect(done.triggerType).toBe('RETRY');

      const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
      const clips = video.output.clips as { kind: string; source: string; attribution: string; license: string; sourceUrl: string }[];
      expect(clips.length).toBeGreaterThanOrEqual(2);
      expect(clips[0]).toMatchObject({
        kind: 'video',
        source: 'pixabay',
        attribution: 'Video by Clipmaker on Pixabay',
        license: 'Pixabay Content License',
        sourceUrl: 'https://pixabay.com/videos/id-101/',
      });
      expect(clips.slice(1).every((cl) => cl.kind === 'image' && cl.attribution === 'Image by Photographer on Pixabay')).toBe(true);

      // Rendered by FFmpeg with credits in the video's sources.
      expect(done.video).toBeTruthy();
      const v = await h.prisma.generatedVideo.findUniqueOrThrow({ where: { id: done.video.id } });
      expect(v.status).toBe('RENDERED');
      expect(v.isDemo).toBe(false);
      expect(JSON.stringify(v.metadata)).toContain('https://pixabay.com/videos/id-101/');

      // 24-hour cache: identical searches (e.g. the title query) were sent once, and the rows expire in ~24 h.
      expect(new Set(apiCalls).size).toBe(apiCalls.length);
      const cached = await h.prisma.providerResponseCache.findMany({ where: { provider: 'pixabay' } });
      expect(cached.length).toBe(apiCalls.length);
      for (const row of cached) {
        const hours = (row.expiresAt.getTime() - row.createdAt.getTime()) / 3_600_000;
        expect(hours).toBeCloseTo(24, 1);
      }
      // Each file was downloaded once (the second image scene came from the storage cache).
      const downloads = fetchMock.mock.calls.filter(
        ([i]) => !String(typeof i === 'string' ? i : i instanceof URL ? i.href : i.url).includes('/api/'),
      );
      expect(downloads).toHaveLength(2);

      // The key never appears in outputs, logs, cache rows or exports.
      const exported = await c.get(`/workflows/${wf.body.id}/export`);
      for (const text of [JSON.stringify(done), JSON.stringify(logs.body), JSON.stringify(cached), JSON.stringify(exported.body)]) {
        expect(text).not.toContain(PIXABAY_KEY);
      }
    } finally {
      await c.put('/settings/mode', { demoMode: true, demoFailureRate: 0 });
    }
  }, 300_000);
});
