import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultNodeConfig } from '@studio/node-registry';
import { client, createHarness, registerAdmin, resetDatabase, waitForExecution, type Client, type Harness } from './harness';

/**
 * Piper integration through the real API, engine and FFmpeg pipeline. Synthesis is done by a
 * deterministic fake Piper (tests/fixtures/fake-piper.mjs) so the suite needs no Python or model;
 * the real Windows runtime is verified separately with `npm run test:piper`.
 */

const VOICE = 'en_US-ljspeech-medium';
const FAKE = path.resolve(import.meta.dirname, '../fixtures/fake-piper.mjs');
const home = mkdtempSync(path.join(tmpdir(), 'studio piper it '));
process.env.PIPER_HOME = home;
process.env.PIPER_DEFAULT_VOICE = VOICE;

let h: Harness;
let admin: Client;
let viewer: Client;
let editor: Client;

function installFakeVoice(id: string) {
  const models = path.join(home, 'models');
  mkdirSync(models, { recursive: true });
  writeFileSync(path.join(models, `${id}.onnx`), Buffer.alloc(1024 * 1024 + 1));
  writeFileSync(
    path.join(models, `${id}.onnx.json`),
    JSON.stringify({
      audio: { sample_rate: 22050, quality: 'medium' },
      num_speakers: 1,
      language: { code: 'en_US', name_english: 'English', country_english: 'United States' },
    }),
  );
  writeFileSync(path.join(models, `${id}.MODEL_CARD`), '# Model card\n* License: public domain\n');
}

async function login(role: 'VIEWER' | 'EDITOR') {
  const email = `${role.toLowerCase()}@studio.test`;
  expect((await admin.post('/users', { name: role, email, password: 'Piper-Test-Password-1', role })).status).toBe(201);
  const c = client(h.server);
  expect((await c.post('/auth/login', { email, password: 'Piper-Test-Password-1' })).status).toBe(200);
  return c;
}

beforeAll(async () => {
  h = await createHarness();
  await resetDatabase(h.prisma);
  admin = client(h.server);
  await registerAdmin(admin);
  viewer = await login('VIEWER');
  editor = await login('EDITOR');
});

afterAll(async () => {
  h?.app.piper.close();
  await h?.close();
});

describe('Piper integration status and voices', () => {
  it('reports "not installed" honestly when there is no runtime', async () => {
    const st = await viewer.get('/integrations/piper/status');
    expect(st.status).toBe(200);
    expect(st.body).toMatchObject({
      state: 'not_installed',
      installed: false,
      apiKeyRequired: false,
      billingRequired: false,
      internetRequiredForSynthesis: false,
    });
    const check = await editor.post('/integrations/piper/test', { mode: 'installation' });
    expect(check.body.ok).toBe(false);
    expect(check.body.message).toMatch(/npm run setup:piper/);
    const voice = await editor.post('/integrations/piper/test', { mode: 'voice' });
    expect(voice.body).toMatchObject({ ok: false });
    expect((await viewer.get('/integrations/piper/status')).body.state).not.toBe('connected');
  });

  it('discovers installed voices, validates the installation and only reports "connected" after real audio', async () => {
    h.app.piper.useRuntimeForTests({ command: process.execPath, args: [FAKE] });
    installFakeVoice(VOICE);
    let st = (await viewer.get('/integrations/piper/status')).body;
    expect(st).toMatchObject({ installed: true, voicesInstalled: 1, defaultVoiceInstalled: true, version: '1.8.0' });
    expect(st.state).not.toBe('connected');
    expect(JSON.stringify(st)).not.toContain(home); // no local paths

    const voices = (await viewer.get('/integrations/piper/voices')).body;
    expect(voices.installed[0]).toMatchObject({ id: VOICE, status: 'ok', licenseClass: 'commercial', sampleRate: 22050 });
    expect(voices.catalog.find((v: { id: string }) => v.id === VOICE).installed).toBe(true);
    expect(voices.catalog.find((v: { id: string }) => v.id === 'en_US-lessac-medium')).toMatchObject({
      installed: false,
      licenseClass: 'non_commercial',
    });

    const install = (await editor.post('/integrations/piper/test', { mode: 'installation' })).body;
    expect(install.ok).toBe(true);
    st = (await viewer.get('/integrations/piper/status')).body;
    // The failed synthesis test above still stands: an installation check alone does not prove synthesis.
    expect(st.state).toBe('error');

    const t = (await editor.post('/integrations/piper/test', { mode: 'voice' })).body;
    expect(t.ok, t.message).toBe(true);
    expect(t.durationSeconds).toBeGreaterThan(1);
    st = (await viewer.get('/integrations/piper/status')).body;
    expect(st.state).toBe('connected');
    expect(st.lastTest).toMatchObject({ ok: true, synthesized: true, voiceId: VOICE });
  });

  it('generates previews for editors, serves them to the owner only, and validates input', async () => {
    const p = await editor.post('/integrations/piper/preview', { voiceId: VOICE });
    expect(p.status).toBe(200);
    expect(p.body.url).toMatch(/^\/api\/integrations\/piper\/preview\/[a-f0-9]{32}$/);
    const audio = await editor.agent.get(p.body.url);
    expect(audio.status).toBe(200);
    expect(audio.headers['content-type']).toBe('audio/wav');
    expect(Buffer.from(audio.body as Buffer).toString('ascii', 0, 4)).toBe('RIFF');
    expect((await admin.agent.get(p.body.url)).status).toBe(404); // another user
    expect((await client(h.server).agent.get(p.body.url)).status).toBe(401); // anonymous
    expect((await editor.post('/integrations/piper/preview', { voiceId: '../../windows/system32' })).status).toBe(400);
    expect((await editor.post('/integrations/piper/preview', { voiceId: 'en_US-ryan-medium' })).body.error.message).toMatch(
      /not installed/,
    );
    expect((await editor.post('/integrations/piper/preview', { text: 'x'.repeat(601) })).status).toBe(400);
    expect((await editor.post('/integrations/piper/preview', { text: 'hi', executable: 'calc.exe' })).status).toBe(400); // strict body
  });

  it('enforces roles on Piper endpoints', async () => {
    expect((await client(h.server).get('/integrations/piper/status')).status).toBe(401);
    expect((await viewer.post('/integrations/piper/test', { mode: 'voice' })).status).toBe(403);
    expect((await viewer.post('/integrations/piper/preview', {})).status).toBe(403);
    expect((await editor.post('/integrations/piper/voices/install', { voiceId: 'en_US-joe-medium' })).status).toBe(403);
    expect((await editor.delete(`/integrations/piper/voices/${VOICE}`)).status).toBe(403);
    expect((await admin.delete(`/integrations/piper/voices/${VOICE}`)).status).toBe(400); // default voice is protected
  });
});

describe('Voiceover node with Piper in the workflow pipeline', () => {
  const node = (id: string, type: string, config: Record<string, unknown> = {}) => ({
    id,
    type,
    position: { x: 0, y: 0 },
    data: { config: { ...defaultNodeConfig(type), ...config }, credentialId: null },
  });
  const edge = (s: string, t: string) => ({ id: `e-${s}-${t}`, source: s, target: t, sourceHandle: null, targetHandle: null });
  const pipeline = (voice: Record<string, unknown>) => ({
    nodes: [
      node('manual', 'trigger.manual'),
      node('prompt', 'input.prompt', { durationSeconds: 10, topic: 'How rainbows form', prompt: 'Explain {{topic}}.' }),
      node('gemini', 'ai.gemini'),
      node('video', 'video.generate', { provider: 'demo', resolution: '720p' }),
      node('voiceover', 'audio.voiceover', voice),
      node('subtitles', 'video.subtitles', { mode: 'file' }),
      node('music', 'audio.music', { source: 'generated', ducking: true }),
      node('render', 'video.render', { quality: 'draft', outroText: '', requireAudio: true }),
    ],
    edges: [
      edge('manual', 'prompt'),
      edge('prompt', 'gemini'),
      edge('gemini', 'video'),
      edge('video', 'voiceover'),
      edge('voiceover', 'subtitles'),
      edge('subtitles', 'music'),
      edge('music', 'render'),
    ],
    settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 30 },
  });

  it('saves and reloads the Piper configuration', async () => {
    const wf = await admin.post('/workflows', {
      name: 'Piper config',
      template: 'blank',
      definition: pipeline({ provider: 'piper', piperVoice: VOICE, sentenceSilence: 0.4, voiceVolume: 1.2 }),
    });
    expect(wf.status).toBe(201);
    const back = await admin.get(`/workflows/${wf.body.id}`);
    const vo = back.body.definition.nodes.find((n: { id: string }) => n.id === 'voiceover');
    expect(vo.data.config).toMatchObject({
      provider: 'piper',
      piperVoice: VOICE,
      sentenceSilence: 0.4,
      voiceVolume: 1.2,
      normalizeLoudness: true,
    });
    expect(vo.data.credentialId).toBeNull();
  });

  it('synthesises each scene locally (also in demo mode), renders with FFmpeg and records $0 usage', async () => {
    const wf = await admin.post('/workflows', {
      name: 'Piper pipeline',
      template: 'blank',
      definition: pipeline({ provider: 'piper', piperVoice: VOICE }),
    });
    const ex = await admin.post(`/workflows/${wf.body.id}/execute`, {});
    expect(ex.status, JSON.stringify(ex.body)).toBe(202);
    const done = await waitForExecution(admin, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status, done.errorMessage).toBe('SUCCESS');
    const nodes = await h.prisma.nodeExecution.findMany({ where: { executionId: ex.body.execution.id } });
    const vo = (nodes.find((n) => n.nodeId === 'voiceover')!.output as { voiceover: any }).voiceover;
    const content = (nodes.find((n) => n.nodeId === 'gemini')!.output as { content: any }).content;
    expect(vo).toMatchObject({ provider: 'piper', isDemo: false, local: true, voiceId: VOICE });
    expect(vo.scenes.map((s: { sceneId: number }) => s.sceneId)).toEqual(content.scenes.map((s: { sceneId: number }) => s.sceneId)); // order kept
    for (const s of vo.scenes) {
      expect(s.key).toMatch(/voice-\d+\.wav$/);
      expect(s.durationSeconds).toBeGreaterThan(0.4);
    }
    // Subtitle boundaries follow the measured narration.
    const subs = (
      nodes.find((n) => n.nodeId === 'subtitles')!.output as { subtitles: { cues: { start: number; end: number }[]; timing: string } }
    ).subtitles;
    expect(subs.timing).toMatch(/measured narration/);
    const firstSceneEnd = vo.scenes[0].durationSeconds + 0.35;
    expect(subs.cues.some((c) => Math.abs(c.start - firstSceneEnd) < 0.1)).toBe(true);

    const video = await h.prisma.generatedVideo.findUnique({ where: { executionId: ex.body.execution.id } });
    expect(video).toMatchObject({ status: 'RENDERED' });
    const expected = vo.scenes.reduce((n: number, s: { durationSeconds: number }) => n + Math.max(s.durationSeconds + 0.35, 1.5), 0);
    expect(video!.duration).toBeGreaterThan(expected - 0.2);
    expect(video!.duration).toBeLessThan(expected + 0.6);

    const usage = await h.prisma.apiUsage.findMany({ where: { executionId: ex.body.execution.id, provider: 'piper' } });
    expect(usage).toHaveLength(content.scenes.length);
    expect(usage.every((u) => u.estimatedCost === 0 && (u.characters ?? 0) > 0 && (u.generatedSeconds ?? 0) > 0)).toBe(true);
    expect(await h.prisma.apiUsage.count({ where: { executionId: ex.body.execution.id, provider: 'google_tts' } })).toBe(0);
  });

  it('fails with a clear message (and never falls back to Google TTS) when the voice is missing', async () => {
    const wf = await admin.post('/workflows', {
      name: 'Piper missing voice',
      template: 'blank',
      definition: pipeline({ provider: 'piper', piperVoice: 'en_US-norman-medium' }),
    });
    const ex = await admin.post(`/workflows/${wf.body.id}/execute`, {});
    const done = await waitForExecution(admin, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status).toBe('FAILED');
    const vo = await h.prisma.nodeExecution.findFirst({ where: { executionId: ex.body.execution.id, nodeId: 'voiceover' } });
    expect(vo).toMatchObject({ status: 'FAILED', errorKind: 'validation' });
    expect(vo!.errorMessage).toMatch(/en_US-norman-medium" is not installed/);
    expect(vo!.errorMessage).not.toContain(home);
    expect(await h.prisma.apiUsage.count({ where: { executionId: ex.body.execution.id, provider: 'google_tts' } })).toBe(0);
  });

  it('keeps the existing demo and Google TTS behaviour (demo mode uses placeholder audio, no Piper)', async () => {
    const wf = await admin.post('/workflows', {
      name: 'Google TTS compat',
      template: 'blank',
      definition: pipeline({ provider: 'google_tts', languageCode: 'en-US', voiceName: '', pitch: 0, audioEncoding: 'MP3' }),
    });
    const ex = await admin.post(`/workflows/${wf.body.id}/execute`, {});
    const done = await waitForExecution(admin, ex.body.execution.id, ['SUCCESS', 'FAILED']);
    expect(done.status, done.errorMessage).toBe('SUCCESS');
    const vo = await h.prisma.nodeExecution.findFirst({ where: { executionId: ex.body.execution.id, nodeId: 'voiceover' } });
    expect((vo!.output as { voiceover: { provider: string; isDemo: boolean } }).voiceover).toMatchObject({
      provider: 'demo',
      isDemo: true,
    });
    expect(await h.prisma.apiUsage.count({ where: { executionId: ex.body.execution.id, provider: 'piper' } })).toBe(0);
  });
});
