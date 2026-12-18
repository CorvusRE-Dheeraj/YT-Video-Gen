import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';
import { WikimediaGate } from '@studio/provider-adapters';
import { wikimediaTestHooks } from '../../apps/api/src/engine/handlers/video';
import { client, createHarness, registerAdmin, resetDatabase, waitFor, waitForExecution, type Client, type Harness } from './harness';

/**
 * Wikimedia Commons integration. Every Wikimedia request is answered by a stubbed
 * fetch: nothing leaves the machine. Media files are generated locally with FFmpeg
 * (a VP9 WebM clip and a JPEG photo), so the real conversion code runs.
 */

const CONTACT = 'it-tests@example.test';

let h: Harness;
let c: Client;
let media: { dir: string; webm: Buffer; jpg: Buffer };

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  c = client(h.server);
  await registerAdmin(c);
  const { runFfmpeg } = await import('../../apps/api/src/media/ffmpeg');
  const dir = await mkdtemp(path.join(tmpdir(), 'wikimedia-media-'));
  await runFfmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=1280x720:r=25:d=3',
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '300k',
      '-deadline',
      'realtime',
      '-cpu-used',
      '8',
      'v.webm',
    ],
    { cwd: dir, timeoutMs: 120_000 },
  );
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=seagreen:s=1920x1080', '-frames:v', '1', 'i.jpg'], { cwd: dir, timeoutMs: 60_000 });
  media = { dir, webm: await readFile(path.join(dir, 'v.webm')), jpg: await readFile(path.join(dir, 'i.jpg')) };
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (media) await rm(media.dir, { recursive: true, force: true });
  await h?.close();
});

afterEach(() => vi.unstubAllGlobals());

// A private gate per test (the process-wide circuit breaker must not leak between tests) and short backoff steps.
beforeEach(() => {
  wikimediaTestHooks.gate = new WikimediaGate();
  wikimediaTestHooks.backoffBaseMs = 5;
  wikimediaTestHooks.cooldownMs = 60_000;
});

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const urlOf = (input: string | URL | Request) => new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** A page shaped like the live formatversion=2 answer; the description repeats the query so it is relevant. */
function videoPage(pageid: number, query: string, license: { name: string; url: string }) {
  return {
    pageid,
    ns: 6,
    title: `File:Footage ${pageid}.webm`,
    videoinfo: [
      {
        size: media.webm.length,
        width: 1280,
        height: 720,
        duration: 3,
        url: `https://upload.wikimedia.org/wikipedia/commons/1/1a/Footage_${pageid}.webm`,
        descriptionurl: `https://commons.wikimedia.org/wiki/File:Footage_${pageid}.webm`,
        mime: 'video/webm',
        mediatype: 'VIDEO',
        extmetadata: {
          LicenseShortName: { value: license.name },
          LicenseUrl: { value: license.url },
          AttributionRequired: { value: 'true' },
          Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Jane">Jane Doe</a>' },
          ImageDescription: { value: `Footage of ${query}` },
        },
        derivatives: [
          {
            src: `https://upload.wikimedia.org/wikipedia/commons/transcoded/1/1a/Footage_${pageid}.webm/Footage_${pageid}.webm.720p.vp9.webm`,
            type: 'video/webm; codecs="vp9, opus"',
            transcodekey: '720p.vp9.webm',
            width: 1280,
            height: 720,
          },
        ],
      },
    ],
  };
}

function imagePage(pageid: number, query: string) {
  return {
    pageid,
    ns: 6,
    title: `File:Photo ${pageid}.jpg`,
    imageinfo: [
      {
        size: media.jpg.length,
        width: 3840,
        height: 2160,
        thumburl: `https://upload.wikimedia.org/wikipedia/commons/thumb/2/2b/Photo_${pageid}.jpg/1920px-Photo_${pageid}.jpg`,
        thumbwidth: 1920,
        thumbheight: 1080,
        url: `https://upload.wikimedia.org/wikipedia/commons/2/2b/Photo_${pageid}.jpg`,
        descriptionurl: `https://commons.wikimedia.org/wiki/File:Photo_${pageid}.jpg`,
        mime: 'image/jpeg',
        mediatype: 'BITMAP',
        extmetadata: {
          LicenseShortName: { value: 'CC0' },
          LicenseUrl: { value: 'http://creativecommons.org/publicdomain/zero/1.0/deed.en' },
          AttributionRequired: { value: 'false' },
          Artist: { value: 'John Roe' },
          ImageDescription: { value: `Photo of ${query}` },
        },
      },
    ],
  };
}

const node = (id: string, type: string, config: Record<string, unknown> = {}, credentialId: string | null = null) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data: { config: { ...defaultNodeConfig(type), ...config }, credentialId },
});
const edge = (s: string, t: string) => ({ id: `e-${s}-${t}`, source: s, target: t, sourceHandle: null, targetHandle: null });
const SETTINGS = { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 30 };

async function createPipeline(name: string, trigger = 'trigger.manual', videoConfig: Record<string, unknown> = {}) {
  const gem = await c.post('/credentials', { name: `Gemini ${name}`, provider: 'gemini', data: { apiKey: 'fake-gemini-key-not-used' } });
  const wf = await c.post('/workflows', {
    name,
    template: 'blank',
    definition: {
      nodes: [
        node('start', trigger),
        node('prompt', 'input.prompt', {
          durationSeconds: 10,
          topic: 'ocean waves on a sandy beach',
          prompt: 'Write a short video about {{topic}}.',
          videoFormat: '16:9',
        }),
        node('gemini', 'ai.gemini', {}, gem.body.id),
        node('wait', 'logic.delay', { seconds: 3 }),
        node('video', 'video.generate', { provider: 'wikimedia', resolution: '720p', ...videoConfig }),
        node('render', 'video.render', { requireAudio: false }),
      ],
      edges: [edge('start', 'prompt'), edge('prompt', 'gemini'), edge('gemini', 'wait'), edge('wait', 'video'), edge('video', 'render')],
      settings: SETTINGS,
    },
  });
  expect(wf.status, JSON.stringify(wf.body)).toBe(201);
  return wf.body.id as string;
}

/** Demo run (Gemini simulated offline) cancelled during the delay, so its script becomes a reusable checkpoint. */
async function checkpointRun(workflowId: string): Promise<string> {
  const first = await c.post(`/workflows/${workflowId}/execute`, {});
  expect(first.status, JSON.stringify(first.body)).toBe(202);
  const id = first.body.execution.id as string;
  await waitFor(
    async () => {
      const e = (await c.get(`/executions/${id}`)).body;
      if (['FAILED', 'SUCCESS', 'CANCELLED'].includes(e.status)) throw new Error(`demo run ended early (${e.status})`);
      return e.nodes?.some((n: { nodeId: string; status: string }) => n.nodeId === 'wait' && n.status === 'RUNNING');
    },
    60_000,
    100,
  );
  await c.post(`/executions/${id}/cancel`);
  await waitForExecution(c, id, ['CANCELLED']);
  return id;
}

async function logsOf(id: string): Promise<string[]> {
  const logs = await c.get(`/executions/${id}/logs?pageSize=300`);
  return (logs.body.items ?? []).map((l: { message: string }) => l.message);
}

describe('Wikimedia Commons setup checks', () => {
  it('needs no credential, reports the contact status without revealing it, and blocks real runs until it is set', async () => {
    const wfId = await createPipeline('Wikimedia validation');
    const integrations = await c.get('/integrations');
    expect(integrations.body.wikimedia).toEqual({ contactConfigured: false });

    // Demo mode: fine (no request is ever sent).
    const demo = await c.post(`/workflows/${wfId}/validate`);
    expect(demo.body.issues.map((i: { code: string }) => i.code)).not.toContain('WIKIMEDIA_CONTACT_MISSING');

    expect((await c.put('/settings/mode', { demoMode: false, demoFailureRate: 0 })).status).toBe(200);
    try {
      const real = await c.post(`/workflows/${wfId}/validate`);
      expect(real.body.valid).toBe(false);
      expect(real.body.issues.find((i: { code: string }) => i.code === 'WIKIMEDIA_CONTACT_MISSING')?.message).toMatch(/WIKIMEDIA_CONTACT/);

      h.app.env.WIKIMEDIA_CONTACT = CONTACT;
      const ok = await c.post(`/workflows/${wfId}/validate`);
      expect(ok.body.issues.map((i: { code: string }) => i.code)).not.toContain('WIKIMEDIA_CONTACT_MISSING');
      const after = await c.get('/integrations');
      expect(after.body.wikimedia).toEqual({ contactConfigured: true });
      expect(JSON.stringify(after.body)).not.toContain(CONTACT);

      // Scheduled (unattended) workflows are allowed: Wikimedia permits automated clients that follow its policy.
      const scheduled = await createPipeline('Wikimedia scheduled', 'trigger.schedule');
      const v = await c.post(`/workflows/${scheduled}/validate`);
      expect(v.body.issues.filter((i: { code: string; severity: string }) => i.severity === 'error')).toEqual([]);
    } finally {
      await c.put('/settings/mode', { demoMode: true, demoFailureRate: 0 });
    }
  });
});

describe('Wikimedia Commons in demo mode', () => {
  it('never contacts Wikimedia and labels the output as demo media', async () => {
    h.app.env.WIKIMEDIA_CONTACT = '';
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error('no request expected in demo mode');
    });
    vi.stubGlobal('fetch', fetchMock);
    const wfId = await createPipeline('Wikimedia demo');
    const run = await c.post(`/workflows/${wfId}/execute`, {});
    expect(run.status).toBe(202);
    const done = await waitForExecution(c, run.body.execution.id, ['SUCCESS', 'FAILED'], 120_000);
    expect(done.status, JSON.stringify(await logsOf(run.body.execution.id))).toBe('SUCCESS');
    const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
    expect(video.output.visuals).toMatchObject({ provider: 'demo', isDemo: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      (await logsOf(run.body.execution.id)).some((m) => /DEMO MODE: using the local demo renderer instead of "wikimedia"/.test(m)),
    ).toBe(true);
  }, 200_000);
});

const BUSY = { error: { code: 'cirrussearch-too-busy-error', info: 'Search is currently too busy. Please try again later.' } };

/**
 * Stub Commons: the first `busy` API calls (or all, with 'always') answer like the real
 * overloaded search cluster; later calls return the pages built by `video`/`image`.
 */
function stubCommons(o: { busy: number | 'always'; video?: (q: string) => unknown[]; image?: (q: string) => unknown[] }) {
  const calls = { api: 0, busy: 0, downloads: 0 };
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = urlOf(input);
    if (url.href.startsWith('https://commons.wikimedia.org/w/api.php?')) {
      calls.api++;
      if (o.busy === 'always' || calls.busy < o.busy) {
        calls.busy++;
        return json(BUSY);
      }
      const q = (url.searchParams.get('gsrsearch') ?? '').replace(/^filetype:\w+ /, '');
      const pages = url.searchParams.get('prop') === 'videoinfo' ? (o.video?.(q) ?? []) : (o.image?.(q) ?? []);
      return json({ batchcomplete: true, query: { pages } });
    }
    if (url.hostname === 'upload.wikimedia.org') {
      calls.downloads++;
      const webm = url.pathname.endsWith('.webm');
      return new Response(new Uint8Array(webm ? media.webm : media.jpg), {
        headers: { 'content-type': webm ? 'video/webm' : 'image/jpeg' },
      });
    }
    throw new Error(`unexpected request to ${url.hostname}${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const CC_BY = { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0' };
type NodeRow = { nodeId: string; status: string; attempt: number; statusDetail: string | null; retryAt: string | null };
const nodeOf = (e: { nodes: NodeRow[] }, id: string) => e.nodes.find((n) => n.nodeId === id)!;

async function inRealMode(fn: () => Promise<void>) {
  expect((await c.put('/settings/mode', { demoMode: false, demoFailureRate: 0 })).status).toBe(200);
  try {
    await fn();
  } finally {
    await c.put('/settings/mode', { demoMode: true, demoFailureRate: 0 });
  }
}

async function retryOf(firstId: string): Promise<string> {
  const retry = await c.post(`/executions/${firstId}/retry`);
  expect(retry.status, JSON.stringify(retry.body)).toBeLessThan(300);
  return (retry.body.execution ?? retry.body).id as string;
}

// These run before the render-pipeline test, while no earlier Commons clips exist to reuse.
describe('Wikimedia Commons when nothing is found or the search stays busy (simulated responses)', () => {
  it('fails clearly in real mode when nothing suitable is found (no simulated fallback)', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'wikimedia' } });
    const wfId = await createPipeline('Wikimedia nothing found', 'trigger.manual', { wikimediaAllowImages: false });
    const firstId = await checkpointRun(wfId);
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = urlOf(input);
      if (url.href.startsWith('https://commons.wikimedia.org/w/api.php?')) return json({ batchcomplete: true, query: { pages: [] } });
      throw new Error(`unexpected request to ${url.hostname}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    await inRealMode(async () => {
      const runId = await retryOf(firstId);
      const done = await waitForExecution(c, runId, ['SUCCESS', 'FAILED'], 120_000);
      expect(done.status).toBe('FAILED');
      const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
      expect(video.status).toBe('FAILED');
      expect(JSON.stringify(video.error ?? video.errorMessage ?? video)).toMatch(/No relevant public-domain, CC0 or CC BY media/);
      expect(await h.prisma.mediaAsset.count({ where: { executionId: runId, source: 'demo' } })).toBe(0);
      expect(fetchMock.mock.calls.every(([i]) => urlOf(i).hostname === 'commons.wikimedia.org')).toBe(true);
      // At most 2 video phrases + 1 photo phrase per scene, and no phrase is searched twice in a run.
      const queries = fetchMock.mock.calls.map(([i]) => urlOf(i).searchParams.get('gsrsearch'));
      expect(new Set(queries).size).toBe(queries.length);
      expect(queries.length).toBeLessThanOrEqual(3 * 2);
    });
  }, 200_000);

  it('falls back to the Local Stock Media Library (photo with zoom/pan) when Commons stays busy, keeping credits', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'wikimedia' } });
    const up = await c.agent
      .post('/api/media-library')
      .set('x-studio-csrf', '1')
      .set('Origin', 'http://localhost:5173')
      .field('title', 'Ocean beach')
      .field('tags', 'ocean, waves, beach, sand, sea')
      .field('license', 'CC0 (fallback test)')
      .field('attribution', 'Test Photographer')
      .attach('file', path.join(media.dir, 'i.jpg'));
    expect(up.status, JSON.stringify(up.body)).toBe(201);

    const wfId = await createPipeline('Wikimedia busy → library', 'trigger.manual', { wikimediaFallback: 'local_library' });
    const firstId = await checkpointRun(wfId);
    const calls = stubCommons({ busy: 'always' });
    await inRealMode(async () => {
      const runId = await retryOf(firstId);
      const done = await waitForExecution(c, runId, ['SUCCESS', 'FAILED'], 170_000);
      const logs = await logsOf(runId);
      expect(done.status, JSON.stringify(logs)).toBe('SUCCESS');
      const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
      expect(video).toMatchObject({ status: 'SUCCESS', attempt: 1, statusDetail: 'using_fallback' });
      const visuals = video.output.visuals;
      expect(visuals.fallback).toMatchObject({ used: true, reason: 'wikimedia_unavailable' });
      expect(visuals.selections.every((s: { source: string }) => s.source === 'local_library')).toBe(true);
      // Photos are animated (zoom or pan), never shown as a static frame.
      expect(visuals.selections.every((s: { mediaType: string; motion: string | null }) => s.mediaType === 'image' && s.motion)).toBe(true);
      expect(video.output.clips.every((cl: { source: string; isDemo: boolean }) => cl.source === 'local_library' && !cl.isDemo)).toBe(true);
      // Bounded retries (1 + 4) for the first phrase, then the circuit breaker stops further searches. No downloads.
      expect(calls.api).toBe(5);
      expect(calls.downloads).toBe(0);
      expect(logs.some((m) => /Wikimedia Commons is busy \(cirrussearch-too-busy-error\); waiting/.test(m))).toBe(true);
      expect(logs.some((m) => /temporarily unavailable/.test(m))).toBe(true);
      // The library item's licence and attribution reach the video description.
      const v = await h.prisma.generatedVideo.findUniqueOrThrow({ where: { id: done.video.id } });
      expect(v.description).toContain('Media credits:');
      expect(v.description).toContain('Test Photographer');
      expect(v.description).toContain('CC0 (fallback test)');
    });
  }, 300_000);

  it('defers (waiting for provider) instead of failing when Commons stays busy and no media exists, then resumes without re-running Gemini', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'wikimedia' } });
    const wfId = await createPipeline('Wikimedia busy → deferred', 'trigger.manual', { wikimediaFallback: 'none' });
    const firstId = await checkpointRun(wfId);
    const calls = stubCommons({ busy: 'always' });
    await inRealMode(async () => {
      const runId = await retryOf(firstId);
      const waiting = await waitFor(
        async () => {
          const e = (await c.get(`/executions/${runId}`)).body;
          if (['FAILED', 'SUCCESS', 'CANCELLED'].includes(e.status)) throw new Error(`ended early: ${e.status} ${e.errorMessage}`);
          const v = nodeOf(e, 'video');
          return e.status === 'WAITING_FOR_PROVIDER' && v.status === 'PENDING' && v.retryAt ? e : null;
        },
        120_000,
        200,
      );
      const video = nodeOf(waiting, 'video');
      expect(video).toMatchObject({ attempt: 1, statusDetail: 'waiting_for_provider' });
      const waitMin = (new Date(video.retryAt!).getTime() - Date.now()) / 60_000;
      expect(waitMin).toBeGreaterThan(13);
      expect(waitMin).toBeLessThanOrEqual(15.1);
      expect(calls).toMatchObject({ api: 5, downloads: 0 });
      // The Gemini script is a reused checkpoint and is not called again; the workflow lock stays held (no overlapping run).
      const gemini = nodeOf(waiting, 'gemini') as NodeRow & { reusedFromId: string | null; completedAt: string };
      expect(gemini.status).toBe('SUCCESS');
      expect(gemini.reusedFromId).toBeTruthy();
      expect((await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } }))?.executionId).toBe(runId);
      expect((await logsOf(runId)).some((m) => /waiting for the provider; .* in 15 min/.test(m))).toBe(true);

      // Recovery does not cut the wait short (the old behaviour re-ran PENDING nodes after 2 minutes).
      await h.runtime.recover();
      await new Promise((r) => setTimeout(r, 500));
      const still = (await c.get(`/executions/${runId}`)).body;
      expect(nodeOf(still, 'video')).toMatchObject({ status: 'PENDING', attempt: 1 });
      expect(calls.api).toBe(5);

      // Commons recovers; the retry becomes due (e.g. after an API restart the in-process timer is gone, recovery takes over).
      stubCommons({
        busy: 0,
        video: (q) => [videoPage(301, q, CC_BY)],
        image: (q) => [imagePage(402, q), imagePage(403, q)],
      });
      wikimediaTestHooks.gate = new WikimediaGate();
      await h.prisma.nodeExecution.updateMany({
        where: { executionId: runId, nodeId: 'video' },
        data: { retryAt: new Date(Date.now() - 60_000) },
      });
      expect((await h.runtime.recover()).requeued).toBeGreaterThanOrEqual(1);
      const done = await waitForExecution(c, runId, ['SUCCESS', 'FAILED'], 170_000);
      expect(done.status, JSON.stringify(await logsOf(runId))).toBe('SUCCESS');
      expect(nodeOf(done, 'video')).toMatchObject({ status: 'SUCCESS', attempt: 2, statusDetail: null, retryAt: null });
      const geminiAfter = nodeOf(done, 'gemini') as NodeRow & { completedAt: string };
      expect(geminiAfter.attempt).toBe(gemini.attempt);
      expect(geminiAfter.completedAt).toBe(gemini.completedAt);
      expect((await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } }))?.executionId ?? null).not.toBe(runId);
    });
  }, 400_000);
});

describe('Wikimedia footage in the render pipeline (real-mode code path, stubbed network)', () => {
  it('prefers licensed video, animates photos as fallback, rejects bad licences, credits creators and renders with FFmpeg', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'wikimedia' } });
    const wfId = await createPipeline('Wikimedia pipeline');
    const firstId = await checkpointRun(wfId);

    // The first video search finds a CC BY clip (next to a share-alike one that must be rejected);
    // later video searches only find share-alike footage, so those scenes use CC0 photos.
    const apiCalls: URL[] = [];
    const agents = new Set<string>();
    let videoSearches = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = urlOf(input);
      agents.add(new Headers(init?.headers).get('user-agent') ?? '');
      if (url.href.startsWith('https://commons.wikimedia.org/w/api.php?')) {
        apiCalls.push(url);
        const q = (url.searchParams.get('gsrsearch') ?? '').replace(/^filetype:\w+ /, '');
        const bySa = { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0' };
        if (url.searchParams.get('prop') === 'videoinfo') {
          videoSearches++;
          const pages =
            videoSearches === 1
              ? [videoPage(100, q, bySa), videoPage(101, q, { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0' })]
              : [videoPage(100, q, bySa)];
          return json({ batchcomplete: true, query: { pages } });
        }
        return json({ batchcomplete: true, query: { pages: [imagePage(202, q), imagePage(203, q)] } });
      }
      if (url.hostname === 'upload.wikimedia.org' && url.pathname.endsWith('.webm')) {
        return new Response(new Uint8Array(media.webm), {
          headers: { 'content-type': 'video/webm', 'content-length': String(media.webm.length) },
        });
      }
      if (url.hostname === 'upload.wikimedia.org' && url.pathname.endsWith('.jpg')) {
        return new Response(new Uint8Array(media.jpg), { headers: { 'content-type': 'image/jpeg' } });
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
      const logs = await logsOf(runId);
      expect(done.status, JSON.stringify(logs)).toBe('SUCCESS');

      const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
      const clips = video.output.clips as {
        kind: string;
        source: string;
        attribution: string;
        license: string;
        sourceUrl: string;
        isDemo: boolean;
      }[];
      const visuals = video.output.visuals as {
        provider: string;
        isDemo: boolean;
        selections: { sceneId: number; pageId: number | null; mediaType: string | null; motion: string | null; license: string | null }[];
        descriptionCredits: string[];
      };
      expect(clips).toHaveLength(3);
      expect(clips.every((cl) => cl.source === 'wikimedia' && cl.kind === 'video' && !cl.isDemo)).toBe(true);
      expect(visuals).toMatchObject({ provider: 'wikimedia', isDemo: false });
      // Scene 1: the CC BY video (never the share-alike one). Scenes 2 and 3: two different CC0 photos, animated.
      expect(visuals.selections.map((s) => [s.pageId, s.mediaType, s.license])).toEqual([
        [101, 'video', 'CC BY 4.0'],
        [202, 'image', 'CC0 1.0'],
        [203, 'image', 'CC0 1.0'],
      ]);
      expect(visuals.selections.slice(1).every((s) => typeof s.motion === 'string')).toBe(true);
      expect(clips[0]!.attribution).toBe(
        '"Footage 101" by Jane Doe, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0), via Wikimedia Commons: https://commons.wikimedia.org/wiki/File:Footage_101.webm — modified: trimmed, cropped and scaled to 1920x1080, audio removed',
      );
      expect(clips[1]!.attribution).toMatch(
        /^"Photo 202" by John Roe, CC0 1\.0 .* — modified: cropped, scaled to 1920x1080 and animated \(/,
      );
      expect(logs.some((m) => /skipped .*Footage 100.*licence not accepted \(CC BY-SA 4\.0\)/.test(m))).toBe(true);

      // FFmpeg converted the WebM and the photos to H.264 clips at the frame size.
      const { probe } = await import('../../apps/api/src/media/ffmpeg');
      const asset = await h.prisma.mediaAsset.findFirstOrThrow({ where: { executionId: runId, storageKey: { endsWith: 'scene-1.mp4' } } });
      const local = path.join(media.dir, 'scene-1.mp4');
      await h.app.storage.downloadToFile(asset.storageKey, local);
      const info = await probe(local);
      expect(info.video).toMatchObject({ width: 1920, height: 1080 });
      expect(asset).toMatchObject({
        source: 'stock',
        license: 'CC BY 4.0',
        sourceUrl: 'https://commons.wikimedia.org/wiki/File:Footage_101.webm',
      });

      // Rendered; credits are stored in the video's description (used by YouTube Upload and manual publishing).
      const v = await h.prisma.generatedVideo.findUniqueOrThrow({ where: { id: done.video.id } });
      expect(v.status).toBe('RENDERED');
      expect(v.isDemo).toBe(false);
      expect(v.description).toContain('Media credits:');
      expect(v.description).toContain('via Wikimedia Commons');
      for (const line of visuals.descriptionCredits) expect(v.description).toContain(line);
      expect(visuals.descriptionCredits).toHaveLength(3);

      // Policy: identifiable User-Agent with the contact, maxlag on every API request, documented endpoint.
      expect([...agents].every((a) => a.startsWith('AIWorkflowStudioBot/') && a.includes(`(${CONTACT})`))).toBe(true);
      expect(apiCalls.every((u) => u.searchParams.get('maxlag') === '5' && u.searchParams.get('formatversion') === '2')).toBe(true);
      // Every file was downloaded once; searches are cached for 24 hours; usage is recorded at $0.
      const downloads = fetchMock.mock.calls.filter(([i]) => urlOf(i).hostname === 'upload.wikimedia.org');
      expect(downloads).toHaveLength(3);
      const cached = await h.prisma.providerResponseCache.findMany({ where: { provider: 'wikimedia' } });
      expect(cached.length).toBe(new Set(apiCalls.map((u) => u.search)).size);
      for (const row of cached) expect((row.expiresAt.getTime() - row.createdAt.getTime()) / 3_600_000).toBeCloseTo(24, 1);
      const usage = await h.prisma.apiUsage.findMany({ where: { executionId: runId, provider: 'wikimedia' } });
      expect(usage.length).toBe(1);
      expect(usage[0]!.estimatedCost).toBe(0);
      // The contact never leaks into outputs, logs or the workflow export.
      const exported = await c.get(`/workflows/${wfId}/export`);
      for (const text of [JSON.stringify(done), JSON.stringify(logs), JSON.stringify(exported.body)]) expect(text).not.toContain(CONTACT);
    } finally {
      await c.put('/settings/mode', { demoMode: true, demoFailureRate: 0 });
    }
  }, 300_000);

  it('cancels promptly while a Wikimedia request is in flight', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'wikimedia' } });
    const wfId = await createPipeline('Wikimedia cancel');
    const firstId = await checkpointRun(wfId);
    let started = 0;
    // The API never answers; only the abort signal ends the request.
    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          started++;
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new DOMException('aborted', 'AbortError')), {
            once: true,
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect((await c.put('/settings/mode', { demoMode: false, demoFailureRate: 0 })).status).toBe(200);
    try {
      const retry = await c.post(`/executions/${firstId}/retry`);
      const runId = (retry.body.execution ?? retry.body).id as string;
      await waitFor(async () => started > 0, 60_000, 50);
      const t0 = Date.now();
      await c.post(`/executions/${runId}/cancel`);
      const done = await waitForExecution(c, runId, ['CANCELLED', 'FAILED', 'SUCCESS'], 30_000);
      expect(done.status).toBe('CANCELLED');
      expect(Date.now() - t0).toBeLessThan(15_000);
      const lock = await h.prisma.executionLock.findUnique({ where: { workflowId: wfId } });
      expect(lock?.executionId ?? null).not.toBe(runId);
    } finally {
      await c.put('/settings/mode', { demoMode: true, demoFailureRate: 0 });
    }
  }, 200_000);
});

// These run after the render-pipeline test, so licensed Commons clips from earlier runs exist.
describe('Wikimedia Commons busy after earlier runs (simulated responses)', () => {
  it('rides out a short busy spell inside the node (backoff), without a node retry or fallback', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'wikimedia' } });
    const wfId = await createPipeline('Wikimedia busy spell');
    const firstId = await checkpointRun(wfId);
    const calls = stubCommons({
      busy: 2,
      video: (q) => [videoPage(501, q, CC_BY)],
      image: (q) => [imagePage(602, q), imagePage(603, q)],
    });
    await inRealMode(async () => {
      const runId = await retryOf(firstId);
      const done = await waitForExecution(c, runId, ['SUCCESS', 'FAILED'], 170_000);
      const logs = await logsOf(runId);
      expect(done.status, JSON.stringify(logs)).toBe('SUCCESS');
      const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
      expect(video).toMatchObject({ status: 'SUCCESS', attempt: 1, statusDetail: null });
      expect(video.output.visuals.fallback).toMatchObject({ used: false });
      expect(video.output.visuals.selections.every((s: { source: string }) => s.source === 'wikimedia')).toBe(true);
      expect(calls.busy).toBe(2);
      expect(logs.filter((m) => /Wikimedia Commons is busy \(cirrussearch-too-busy-error\)/.test(m))).toHaveLength(2);
    });
  }, 300_000);

  it('uses cached Commons search results and already downloaded files when Commons stays busy', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    // The cache still holds the answers of the previous test (24 h).
    expect(await h.prisma.providerResponseCache.count({ where: { provider: 'wikimedia' } })).toBeGreaterThan(0);
    // An extra keyword makes every phrase new (not cached), so the search itself has to go to the busy server.
    const wfId = await createPipeline('Wikimedia busy → cache', 'trigger.manual', { wikimediaFallback: 'none', stockQuerySuffix: 'coast' });
    const firstId = await checkpointRun(wfId);
    const calls = stubCommons({ busy: 'always' });
    await inRealMode(async () => {
      const runId = await retryOf(firstId);
      const done = await waitForExecution(c, runId, ['SUCCESS', 'FAILED'], 170_000);
      const logs = await logsOf(runId);
      expect(done.status, JSON.stringify(logs)).toBe('SUCCESS');
      const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
      expect(video).toMatchObject({ statusDetail: 'using_fallback' });
      expect(video.output.visuals.fallback).toMatchObject({ used: true, reason: 'wikimedia_unavailable' });
      const selections = video.output.visuals.selections as { source: string; pageId: number; license: string }[];
      // The cached answers (file 501) are tried first; a scene they do not fit uses an earlier licensed clip instead.
      expect(
        selections.some((s) => s.source === 'wikimedia_cache' && s.pageId === 501),
        JSON.stringify(logs),
      ).toBe(true);
      expect(selections.every((s) => ['wikimedia_cache', 'previous_run'].includes(s.source))).toBe(true);
      expect(logs.some((m) => /from cached Wikimedia Commons search results/.test(m))).toBe(true);
      expect(calls.api).toBe(5);
      expect(selections.every((s) => ['CC BY 4.0', 'CC0 1.0'].includes(s.license))).toBe(true);
      // Licensed files were already downloaded once: nothing is fetched from upload.wikimedia.org again.
      expect(calls.downloads).toBe(0);
    });
  }, 300_000);

  it('reuses licensed Commons clips from earlier runs (no request, credits kept) when Commons stays busy', async () => {
    h.app.env.WIKIMEDIA_CONTACT = CONTACT;
    // No cached search answers either: only clips rendered by earlier runs can help.
    await h.prisma.providerResponseCache.deleteMany({ where: { provider: 'wikimedia' } });
    const wfId = await createPipeline('Wikimedia busy → earlier clips', 'trigger.manual', { wikimediaFallback: 'none' });
    const firstId = await checkpointRun(wfId);
    const calls = stubCommons({ busy: 'always' });
    await inRealMode(async () => {
      const runId = await retryOf(firstId);
      const done = await waitForExecution(c, runId, ['SUCCESS', 'FAILED'], 170_000);
      const logs = await logsOf(runId);
      expect(done.status, JSON.stringify(logs)).toBe('SUCCESS');
      const video = done.nodes.find((n: { nodeId: string }) => n.nodeId === 'video');
      expect(video).toMatchObject({ status: 'SUCCESS', attempt: 1, statusDetail: 'using_fallback' });
      const visuals = video.output.visuals;
      expect(visuals.fallback).toMatchObject({ used: true, reason: 'wikimedia_unavailable' });
      expect(visuals.selections.every((s: { source: string; pageId: number }) => s.source === 'previous_run' && s.pageId > 0)).toBe(true);
      expect(calls.downloads).toBe(0);
      // Credits are the original Commons credit lines (author, licence, link, changes).
      for (const line of visuals.descriptionCredits as string[])
        expect(line).toMatch(/via Wikimedia Commons: https:\/\/commons\.wikimedia\.org\//);
      const v = await h.prisma.generatedVideo.findUniqueOrThrow({ where: { id: done.video.id } });
      for (const line of visuals.descriptionCredits as string[]) expect(v.description).toContain(line);
      expect(logs.some((m) => /reusing the licensed Wikimedia Commons clip/.test(m))).toBe(true);
    });
  }, 300_000);
});
