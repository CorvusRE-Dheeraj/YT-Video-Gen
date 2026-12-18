import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';
import { FRONTEND_URL } from './env';
import { client, createHarness, registerAdmin, resetDatabase, waitFor, waitForExecution, type Client, type Harness } from './harness';

/**
 * Local Stock Media Library through the real API, engine, scheduler and FFmpeg pipeline.
 * Fixtures are real MP4/PNG files generated with the bundled FFmpeg. Any outgoing HTTP request
 * fails the suite: this provider must never call Pexels, Pixabay or any other service.
 */

const require = createRequire(import.meta.url);
const FFMPEG = require('ffmpeg-static') as string;
const dir = mkdtempSync(path.join(tmpdir(), 'studio library it '));

function ffmpeg(args: string[]) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}
function makeVideo(name: string, w: number, h: number, seconds: number, source = 'testsrc2') {
  const out = path.join(dir, name);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `${source}=size=${w}x${h}:rate=25`,
    '-t',
    String(seconds),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    out,
  ]);
  return out;
}
function makeImage(name: string, w: number, h: number) {
  const out = path.join(dir, name);
  ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}`, '-frames:v', '1', out]);
  return out;
}

const fetchCalls: string[] = [];
let h: Harness;
let admin: Client;
let viewer: Client;
const files: Record<string, string> = {};

async function upload(c: Client, file: string, fields: Record<string, string>) {
  let req = c.agent.post('/api/media-library').set('x-studio-csrf', '1').set('Origin', FRONTEND_URL);
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.attach('file', file);
}

const node = (id: string, type: string, config: Record<string, unknown> = {}) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data: { config: { ...defaultNodeConfig(type), ...config }, credentialId: null },
});
const edge = (s: string, t: string) => ({ id: `e-${s}-${t}`, source: s, target: t, sourceHandle: null, targetHandle: null });

/** The full automatic pipeline: schedule (every 10 min) → … → YouTube (private) → published. */
function pipeline(opts: { trigger?: 'schedule' | 'manual'; format?: '16:9' | '9:16'; video?: Record<string, unknown> } = {}) {
  const trigger =
    opts.trigger === 'manual'
      ? node('trigger', 'trigger.manual')
      : node('trigger', 'trigger.schedule', { mode: 'interval', interval: 10, intervalUnit: 'minutes', timezone: 'UTC', enabled: true });
  const chain = [
    trigger,
    node('prompt', 'input.prompt', {
      topic: 'How rainbows form',
      prompt: 'Explain {{topic}}.',
      durationSeconds: 15,
      videoFormat: opts.format ?? '16:9',
      callToAction: '',
    }),
    node('gemini', 'ai.gemini'),
    node('video', 'video.generate', { provider: 'local_library', resolution: '1080p', ...(opts.video ?? {}) }),
    node('voiceover', 'audio.voiceover', { provider: 'demo' }),
    node('subtitles', 'video.subtitles', { mode: 'both' }),
    node('music', 'audio.music', { source: 'generated', ducking: true }),
    node('render', 'video.render', { quality: 'draft', outroText: '' }),
    node('thumbnail', 'video.thumbnail'),
    node('approval', 'logic.approval', { requireApproval: false }),
    node('youtube', 'publish.youtube', { privacyStatus: 'private' }),
    node('published', 'output.published'),
  ];
  return {
    nodes: chain,
    edges: chain.slice(1).map((n, i) => edge(chain[i]!.id, n.id)),
    settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 30 },
  };
}

beforeAll(async () => {
  files.rainbow = makeVideo('rainbow sky.mp4', 1920, 1080, 12);
  files.example = makeVideo('desk.mp4', 1280, 720, 3, 'smptebars'); // shorter than a scene: will be looped
  files.portrait = makeVideo('phone portrait.mp4', 720, 1280, 10);
  files.photo = makeImage('clock.png', 1600, 900);
  files.tiny = makeVideo('tiny.mp4', 160, 120, 2);
  files.text = path.join(dir, 'not-a-video.mp4');
  writeFileSync(files.text, 'this is not a video');

  vi.stubGlobal('fetch', async (input: unknown) => {
    fetchCalls.push(String(input));
    throw new Error(`Unexpected external request: ${String(input)}`);
  });
  h = await createHarness();
  await resetDatabase(h.prisma);
  admin = client(h.server);
  await registerAdmin(admin);
  expect(
    (await admin.post('/users', { name: 'V', email: 'viewer@studio.test', password: 'Viewer-Password-123', role: 'VIEWER' })).status,
  ).toBe(201);
  viewer = client(h.server);
  expect((await viewer.post('/auth/login', { email: 'viewer@studio.test', password: 'Viewer-Password-123' })).status).toBe(200);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await h?.close();
});

describe('validation before a run starts', () => {
  it('refuses to activate or run a library workflow while the library is empty', async () => {
    const wf = await admin.post('/workflows', { name: 'Library (empty)', template: 'blank', definition: pipeline() });
    expect(wf.status).toBe(201);
    const v = await admin.post(`/workflows/${wf.body.id}/validate`, {});
    expect(v.body.issues.find((i: { code: string }) => i.code === 'MEDIA_LIBRARY_EMPTY')?.message).toMatch(/Settings → Media library/);
    const act = await admin.post(`/workflows/${wf.body.id}/activate`);
    expect(act.status).toBe(400);
    expect(JSON.stringify(act.body)).toMatch(/MEDIA_LIBRARY_EMPTY/);

    const manual = await admin.post('/workflows', {
      name: 'Library manual (empty)',
      template: 'blank',
      definition: pipeline({ trigger: 'manual' }),
    });
    const ex = await admin.post(`/workflows/${manual.body.id}/execute`, {});
    expect(ex.status).toBe(400);
    expect(ex.body.error.message).toMatch(/Local Stock Media Library has no usable/);
  });
});

describe('media library API', () => {
  it('rejects uploads without a licence, of the wrong type, or too small', async () => {
    const noLicense = await upload(admin, files.rainbow!, { tags: 'rainbow' });
    expect(noLicense.status).toBe(400);
    expect(JSON.stringify(noLicense.body)).toMatch(/licen/i);
    const text = await upload(admin, files.text!, { license: 'Own footage' });
    expect(text.status).toBe(400);
    expect(text.body.error.message).toMatch(/Unsupported file type/);
    const tiny = await upload(admin, files.tiny!, { license: 'Own footage' });
    expect(tiny.status).toBe(400);
    expect(tiny.body.error.message).toMatch(/too small/);
  });

  it('stores licensed videos and photos with metadata measured by FFprobe', async () => {
    const a = await upload(admin, files.rainbow!, {
      title: 'Rainbow over hills',
      tags: 'Rainbow, sky, weather , rainbow',
      category: 'Nature',
      description: 'A rainbow after the rain',
      license: 'Own footage',
      attribution: 'Filmed by the channel owner',
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body).toMatchObject({
      kind: 'CLIP',
      source: 'library',
      width: 1920,
      height: 1080,
      category: 'nature',
      tags: ['rainbow', 'sky', 'weather'],
      license: 'Own footage',
      mimeType: 'video/mp4',
    });
    expect(a.body.durationSeconds).toBeGreaterThan(11.5);
    expect(a.body.storageKey).toMatch(/^library\//);

    for (const [file, fields] of [
      [files.example!, { title: 'Hands at a desk', tags: 'practical, example, desk, hands', category: 'nature', license: 'CC0 (example)' }],
      [files.portrait!, { title: 'Phone in hand', tags: 'phone, mistake, warning', license: 'Purchased licence #42' }],
      [files.photo!, { title: 'Clock', tags: 'clock, time, tip', license: 'Own photo' }],
    ] as const) {
      const r = await upload(admin, file, fields);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const dup = await upload(admin, files.rainbow!, { license: 'Own footage' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toMatch(/already in the library/);
  });

  it('lists, filters, streams, edits and keeps library items apart from music uploads', async () => {
    const list = await admin.get('/media-library');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(4);
    // Libraries are private to their owner (like credentials and music uploads).
    const other = await viewer.get('/media-library');
    expect(other.status).toBe(200);
    expect(other.body.total).toBe(0);
    expect(list.body.summary).toMatchObject({
      videos: 3,
      images: 1,
      landscape: 3,
      portrait: 1,
      categories: { nature: { videos: 2, images: 0 } },
    });
    expect((await admin.get('/media-library?q=rainbow')).body.items).toHaveLength(1);
    expect((await admin.get('/media-library?kind=image')).body.items).toHaveLength(1);
    expect((await admin.get('/media')).body.items).toHaveLength(0); // music/logo list is unchanged

    const photo = list.body.items.find((i: { title: string }) => i.title === 'Clock');
    const range = await admin.agent.get(`/api/media-library/${photo.id}/file`).set('Range', 'bytes=0-15');
    expect(range.status).toBe(206);
    expect((await viewer.agent.get(`/api/media-library/${photo.id}/file`)).status).toBe(404); // not the viewer's file

    const edited = await admin.patch(`/media-library/${photo.id}`, { tags: 'clock, time, tip, saves time', description: 'Wall clock' });
    expect(edited.status).toBe(200);
    expect(edited.body.tags).toEqual(['clock', 'time', 'tip', 'saves time']);

    expect((await viewer.post('/media-library', {})).status).toBe(403);
    expect((await viewer.patch(`/media-library/${photo.id}`, { title: 'x' })).status).toBe(403);
    expect((await client(h.server).get('/media-library')).status).toBe(401);
  });
});

describe('Video Generation with the Local Stock Media Library', () => {
  it('matches scenes to tagged media, trims/crops/resizes with FFmpeg and renders a real 1080p MP4 (16:9)', async () => {
    const wf = await admin.post('/workflows', { name: 'Library 16:9', template: 'blank', definition: pipeline({ trigger: 'manual' }) });
    const ex = await admin.post(`/workflows/${wf.body.id}/execute`, {});
    expect(ex.status, JSON.stringify(ex.body)).toBe(202);
    const done = await waitForExecution(admin, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status, done.errorMessage).toBe('SUCCESS');

    const nodes = await h.prisma.nodeExecution.findMany({ where: { executionId: ex.body.execution.id } });
    const out = nodes.find((n) => n.nodeId === 'video')!.output as {
      clips: { sceneId: number; source: string; isDemo: boolean; key: string; kind: string; license: string }[];
      visuals: { provider: string; selections: { sceneId: number; title: string; reason: string; matchedTerms: string[] }[] };
    };
    expect(out.visuals.provider).toBe('local_library');
    expect(out.clips.every((c) => c.source === 'local_library' && c.isDemo === false)).toBe(true);
    const byScene = new Map(out.visuals.selections.map((s) => [s.sceneId, s]));
    expect(byScene.get(1)).toMatchObject({ title: 'Rainbow over hills', reason: 'keyword_match' });
    expect(byScene.get(3)).toMatchObject({ title: 'Hands at a desk', reason: 'keyword_match' });
    expect(byScene.get(3)!.matchedTerms).toEqual(expect.arrayContaining(['practical', 'example']));

    // Every video clip was trimmed, centre-cropped and resized to exactly 1920x1080 by FFmpeg.
    const { probe } = await import('../../apps/api/src/media/ffmpeg');
    for (const c of out.clips.filter((c) => c.kind === 'video')) {
      const local = path.join(dir, `clip-${c.sceneId}.mp4`);
      await h.app.storage.downloadToFile(c.key, local);
      const info = await probe(local);
      expect(info.video).toMatchObject({ width: 1920, height: 1080 });
      expect(info.audio).toBeUndefined();
    }

    const video = await h.prisma.generatedVideo.findUnique({ where: { executionId: ex.body.execution.id } });
    expect(video).toMatchObject({ status: 'RENDERED', resolution: '1920x1080', aspectRatio: '16:9' });
    const final = path.join(dir, 'final-16x9.mp4');
    await h.app.storage.downloadToFile(video!.videoPath, final);
    const info = await probe(final);
    expect(info.video).toMatchObject({ codec: 'h264', width: 1920, height: 1080 });
    expect(info.audio).toBeDefined();
    expect(info.durationSeconds).toBeGreaterThan(10);

    // Licence and attribution travel with the clips.
    const assets = await h.prisma.mediaAsset.findMany({ where: { executionId: ex.body.execution.id, source: 'library' } });
    expect(assets.length).toBe(3);
    expect(assets.every((a) => a.license && a.attribution)).toBe(true);
    expect(fetchCalls).toEqual([]);
  });

  it('prefers portrait footage for 9:16 and renders 1080x1920', async () => {
    const wf = await admin.post('/workflows', {
      name: 'Library 9:16',
      template: 'blank',
      definition: pipeline({ trigger: 'manual', format: '9:16' }),
    });
    const ex = await admin.post(`/workflows/${wf.body.id}/execute`, {});
    const done = await waitForExecution(admin, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status, done.errorMessage).toBe('SUCCESS');
    const video = await h.prisma.generatedVideo.findUnique({ where: { executionId: ex.body.execution.id } });
    expect(video).toMatchObject({ status: 'RENDERED', resolution: '1080x1920', aspectRatio: '9:16' });
    const vnode = await h.prisma.nodeExecution.findFirst({ where: { executionId: ex.body.execution.id, nodeId: 'video' } });
    const sel = (vnode!.output as { visuals: { selections: { title: string; reason: string }[] } }).visuals.selections;
    // Scenes without a tag match fall back to the best-fitting orientation: the only portrait clip.
    expect(sel.filter((s) => s.reason === 'best_available').every((s) => s.title === 'Phone in hand')).toBe(true);
    expect(fetchCalls).toEqual([]);
  });

  it('fails clearly (no silent fallback) when a match is required and a scene has none', async () => {
    const wf = await admin.post('/workflows', {
      name: 'Library strict',
      template: 'blank',
      definition: pipeline({
        trigger: 'manual',
        video: { libraryRequireMatch: true, libraryAllowImages: false, libraryCategory: 'nature' },
      }),
    });
    const ex = await admin.post(`/workflows/${wf.body.id}/execute`, {});
    const done = await waitForExecution(admin, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status).toBe('FAILED');
    const v = await h.prisma.nodeExecution.findFirst({ where: { executionId: ex.body.execution.id, nodeId: 'video' } });
    expect(v).toMatchObject({ status: 'FAILED', errorKind: 'not_found' });
    expect(v!.errorMessage).toMatch(/No library media matches 1 scene\(s\).*scene 2/);
  });
});

describe('scheduled automation every 10 minutes', () => {
  let wfId = '';

  it('activates a 10-minute schedule and the scheduler runs it without manual intervention', async () => {
    const wf = await admin.post('/workflows', { name: 'Library every 10 min', template: 'blank', definition: pipeline() });
    wfId = wf.body.id;
    const act = await admin.post(`/workflows/${wfId}/activate`);
    expect(act.status, JSON.stringify(act.body)).toBe(200);
    const sched = await h.prisma.workflowSchedule.findUniqueOrThrow({ where: { workflowId: wfId } });
    expect(sched).toMatchObject({ enabled: true, pattern: '*/10 * * * *', description: 'Every 10 minutes' });
    expect(sched.nextRunAt!.getTime() - Date.now()).toBeLessThanOrEqual(600_000);

    // Make the slot due now; the database poller (inline driver) picks it up by itself.
    await h.prisma.workflowSchedule.update({ where: { workflowId: wfId }, data: { nextRunAt: new Date(Date.now() - 1000) } });
    const exec = await waitFor(() => h.prisma.execution.findFirst({ where: { workflowId: wfId, triggerType: 'SCHEDULE' } }), 40_000);
    const done = await waitForExecution(admin, exec.id, ['SUCCESS', 'FAILED']);
    expect(done.status, done.errorMessage).toBe('SUCCESS');

    const after = await h.prisma.workflowSchedule.findUniqueOrThrow({ where: { workflowId: wfId } });
    expect(after.lastRunAt).not.toBeNull();
    // "*/10 * * * *" runs on the clock's ten-minute marks; the next run is the next mark, within 10 minutes.
    expect(after.nextRunAt!.getTime() % 600_000).toBe(0);
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(after.nextRunAt!.getTime() - Date.now()).toBeLessThanOrEqual(600_000);

    const uploads = await h.prisma.youTubeUpload.findMany({ where: { executionId: exec.id } });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ privacyStatus: 'private' });
    expect(uploads[0]).toMatchObject({ isSimulated: true }); // demo mode: simulated upload, nothing sent to YouTube
    expect(uploads[0]!.youtubeVideoId ?? '').toMatch(/^demo_/);
    expect(fetchCalls).toEqual([]);
  });

  it('skips an overlapping run, never duplicates a slot, and uploads once per video', async () => {
    const { fireScheduledRun } = await import('../../apps/api/src/scheduler/scheduler');
    const base = Math.floor(Date.now() / 600_000) * 600_000 + 3_600_000;
    await fireScheduledRun(h.app, h.runtime, wfId, new Date(base));
    await fireScheduledRun(h.app, h.runtime, wfId, new Date(base)); // same slot again (e.g. two pollers)
    await fireScheduledRun(h.app, h.runtime, wfId, new Date(base + 600_000)); // next slot while the first still runs

    const runs = await h.prisma.execution.findMany({
      where: { workflowId: wfId, scheduledAt: { gte: new Date(base) } },
      orderBy: { scheduledAt: 'asc' },
    });
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ status: 'SKIPPED' });
    expect(runs[1]!.errorMessage).toMatch(/Skipped overlapping scheduled run/);
    const done = await waitForExecution(admin, runs[0]!.id, ['SUCCESS', 'FAILED']);
    expect(done.status, done.errorMessage).toBe('SUCCESS');

    const videos = await h.prisma.generatedVideo.findMany({ where: { workflowId: wfId } });
    const uploads = await h.prisma.youTubeUpload.findMany({ where: { generatedVideo: { workflowId: wfId } } });
    expect(uploads.length).toBe(videos.length);
    expect(new Set(uploads.map((u) => u.generatedVideoId)).size).toBe(uploads.length);
  });

  it('a scheduled run fails before starting (with a clear message) when the library no longer has usable media', async () => {
    const wf = await admin.post('/workflows', {
      name: 'Library schedule (city)',
      template: 'blank',
      definition: pipeline({ video: { libraryCategory: 'city' } }),
    });
    // Activation is refused: the category is empty.
    const act = await admin.post(`/workflows/${wf.body.id}/activate`);
    expect(act.status).toBe(400);
    expect(JSON.stringify(act.body)).toMatch(/category \\"city\\"/);

    // If media disappears after activation, the scheduled run is recorded as FAILED without running any node.
    const { fireScheduledRun } = await import('../../apps/api/src/scheduler/scheduler');
    await h.prisma.mediaAsset.updateMany({ where: { source: 'library' }, data: { source: 'library-hidden' } });
    await fireScheduledRun(h.app, h.runtime, wfId, new Date(Math.floor(Date.now() / 600_000) * 600_000 + 7_200_000));
    await h.prisma.mediaAsset.updateMany({ where: { source: 'library-hidden' }, data: { source: 'library' } });
    const failed = await h.prisma.execution.findFirst({ where: { workflowId: wfId, status: 'FAILED', triggerType: 'SCHEDULE' } });
    expect(failed!.errorMessage).toMatch(/Workflow is invalid: .*Local Stock Media Library has no usable videos or photos/);
    expect(await h.prisma.nodeExecution.count({ where: { executionId: failed!.id } })).toBe(0);
    expect(fetchCalls).toEqual([]);
  });
});
