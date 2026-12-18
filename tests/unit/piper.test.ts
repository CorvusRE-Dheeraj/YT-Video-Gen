import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { credentialSpecFor, getNodeDefinition, parseNodeConfig } from '@studio/node-registry';
import {
  PIPER_VOICE_CATALOG,
  Semaphore,
  buildPiperArgs,
  catalogFilesFor,
  isValidVoiceId,
  modelCardLicense,
  normalizeNarration,
  parseVoiceConfig,
  parseWavHeader,
  piperChildEnv,
  runPiper,
  sanitizePiperStderr,
} from '@studio/provider-adapters';
import { validateWorkflow } from '@studio/workflow-engine';
import { describe, expect, it } from 'vitest';
import { PiperService } from '../../apps/api/src/services/piper';

const FAKE = path.resolve(import.meta.dirname, '../fixtures/fake-piper.mjs');
const fakeRuntime = { command: process.execPath, args: [FAKE] };
const VOICE = 'en_US-ljspeech-medium';
const CONFIG = {
  audio: { sample_rate: 22050, quality: 'medium' },
  num_speakers: 1,
  language: { code: 'en_US', name_english: 'English', country_english: 'United States' },
};

function wav(seconds: number, opts: { format?: number; rate?: number } = {}) {
  const rate = opts.rate ?? 22050;
  const data = Buffer.alloc(Math.round(seconds * rate) * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(opts.format ?? 1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A Piper home with one (fake) installed voice. */
function piperHome(opts: { voice?: boolean; badConfig?: boolean } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'piper unit '));
  const models = path.join(home, 'models');
  mkdirSync(models, { recursive: true });
  if (opts.voice !== false) {
    writeFileSync(path.join(models, `${VOICE}.onnx`), Buffer.alloc(1024 * 1024 + 10));
    writeFileSync(path.join(models, `${VOICE}.onnx.json`), opts.badConfig ? '{"audio":{}}' : JSON.stringify(CONFIG));
    writeFileSync(path.join(models, `${VOICE}.MODEL_CARD`), '# Model card\n\n* License: public domain\n');
  }
  return { home, models };
}

function service(home: { home: string; models: string }, over: Partial<ConstructorParameters<typeof PiperService>[0]> = {}) {
  const s = new PiperService({
    enabled: true,
    home: home.home,
    modelsDir: home.models,
    executable: '',
    defaultVoice: VOICE,
    timeoutMs: 20_000,
    maxConcurrent: 1,
    maxChars: 200,
    ...over,
  });
  s.useRuntimeForTests(fakeRuntime);
  return s;
}

describe('Piper voice ids and catalogue', () => {
  it('accepts catalogue-style ids and rejects traversal or malformed ids', () => {
    expect(isValidVoiceId('en_US-ljspeech-medium')).toBe(true);
    expect(isValidVoiceId('en_GB-cori-high')).toBe(true);
    for (const bad of [
      '../en_US-x-medium',
      'en_US-ljspeech-medium/../../x',
      'en-US-ljspeech-medium',
      'en_US-ljspeech-ultra',
      'EN_US-a-medium',
      '',
    ])
      expect(isValidVoiceId(bad)).toBe(false);
  });

  it('reviews licences: default voice is commercial-safe, the suggested lessac/ryan/amy/alan voices are flagged', () => {
    expect(PIPER_VOICE_CATALOG.find((v) => v.id === VOICE)?.licenseClass).toBe('commercial');
    for (const id of ['en_US-lessac-medium', 'en_US-ryan-medium', 'en_GB-alan-medium'])
      expect(PIPER_VOICE_CATALOG.find((v) => v.id === id)?.licenseClass).toBe('non_commercial');
    expect(PIPER_VOICE_CATALOG.find((v) => v.id === 'en_US-amy-medium')?.licenseClass).toBe('unknown');
    expect(PIPER_VOICE_CATALOG.every((v) => isValidVoiceId(v.id))).toBe(true);
    expect(modelCardLicense('# Card\n* License: CC0\n')).toBe('CC0');
  });

  it('extracts and validates catalogue files (paths, sizes, MD5)', () => {
    const md5 = 'a'.repeat(32);
    const catalog = {
      [VOICE]: {
        files: {
          'en/en_US/ljspeech/medium/en_US-ljspeech-medium.onnx': { size_bytes: 100, md5_digest: md5 },
          'en/en_US/ljspeech/medium/en_US-ljspeech-medium.onnx.json': { size_bytes: 10, md5_digest: md5 },
          'en/en_US/ljspeech/medium/MODEL_CARD': { size_bytes: 5, md5_digest: md5 },
        },
      },
    };
    const f = catalogFilesFor(catalog, VOICE);
    expect(f.onnx.path).toBe('en/en_US/ljspeech/medium/en_US-ljspeech-medium.onnx');
    expect(f.card?.path).toMatch(/MODEL_CARD$/);
    expect(() => catalogFilesFor(catalog, 'en_US-nobody-medium')).toThrow(/not in the official/);
    expect(() =>
      catalogFilesFor({ [VOICE]: { files: { '../../evil/en_US-ljspeech-medium.onnx': { size_bytes: 1, md5_digest: md5 } } } }, VOICE),
    ).toThrow();
    expect(() =>
      catalogFilesFor({ [VOICE]: { files: { 'en/en_US/ljspeech/medium/en_US-ljspeech-medium.onnx': { size_bytes: 1 } } } }, VOICE),
    ).toThrow(/checksum/);
  });

  it('parses voice configuration and rejects invalid files', () => {
    expect(parseVoiceConfig(CONFIG)).toMatchObject({ sampleRate: 22050, languageCode: 'en_US', country: 'United States' });
    expect(() => parseVoiceConfig({ audio: {} })).toThrow(/sample_rate/);
    expect(() => parseVoiceConfig('nope')).toThrow();
  });
});

describe('Piper subprocess safety', () => {
  it('never puts narration on the command line and clamps parameters', () => {
    const args = buildPiperArgs(
      { command: 'python', args: ['-m', 'piper'] },
      {
        modelPath: 'C:\\Users\\A B\\OneDrive\\models\\v.onnx',
        configPath: 'C:\\Users\\A B\\OneDrive\\models\\v.onnx.json',
        outFile: 'C:\\tmp dir\\o.wav',
        speakingRate: 3,
        sentenceSilence: 9,
        volume: 0,
      },
    );
    expect(args.slice(0, 2)).toEqual(['-m', 'piper']);
    expect(args).toContain('C:\\Users\\A B\\OneDrive\\models\\v.onnx'); // one argv entry, spaces intact (no shell)
    expect(args[args.indexOf('--length-scale') + 1]).toBe('0.500'); // rate clamped to 2
    expect(args[args.indexOf('--sentence-silence') + 1]).toBe('2.00');
    expect(args[args.indexOf('--volume') + 1]).toBe('0.10');
  });

  it('normalises narration to one printable line', () => {
    expect(normalizeNarration('  Hello\u0000 world\n\nNext\tline\u2028end  ')).toBe('Hello world Next line end');
    expect(normalizeNarration('\u0007\u001b ')).toBe('');
    expect(normalizeNarration('Café — naïve')).toBe('Café — naïve');
  });

  it('passes no secrets to the child process', () => {
    const env = piperChildEnv({
      PATH: '/bin',
      DATABASE_URL: 'postgres://x',
      ENCRYPTION_KEY: 'k',
      GEMINI_API_KEY: 'g',
      SYSTEMROOT: 'C:\\Windows',
    });
    expect(env).toMatchObject({ PATH: '/bin', SYSTEMROOT: 'C:\\Windows', PYTHONUTF8: '1' });
    expect(Object.keys(env)).not.toContain('DATABASE_URL');
    expect(Object.keys(env)).not.toContain('ENCRYPTION_KEY');
    expect(Object.keys(env)).not.toContain('GEMINI_API_KEY');
  });

  it('sanitises stderr (no absolute paths)', () => {
    const s = sanitizePiperStderr('Traceback\n  File "C:\\Users\\me\\x.py", line 1\n  File "/home/me/y.py"\nError: boom');
    expect(s).not.toMatch(/Users|home\/me/);
    expect(s).toContain('Error: boom');
  });

  it('runs the process with stdin text, and maps failure, timeout, cancellation and a missing runtime', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'piper run '));
    const ok = path.join(dir, 'ok.wav');
    const text = 'Hello "quoted" $(whoami) && del /q *.* ; `x` | y';
    await runPiper(fakeRuntime, [...fakeRuntime.args, '--output-file', ok], { text, timeoutMs: 20_000 });
    const sidecar = JSON.parse(readFileSync(`${ok}.args.json`, 'utf8')) as { argv: string[]; stdin: string };
    expect(sidecar.stdin.trim()).toBe(text);
    expect(sidecar.argv.join(' ')).not.toContain('whoami');
    expect(parseWavHeader(readFileSync(ok)).durationSeconds).toBeGreaterThan(0.5);

    await expect(
      runPiper(fakeRuntime, [...fakeRuntime.args, '--output-file', path.join(dir, 'f.wav')], { text: 'FAIL_NOW', timeoutMs: 20_000 }),
    ).rejects.toMatchObject({
      kind: 'internal',
      message: expect.stringMatching(/exited with code 3.*model exploded/),
    });
    await expect(
      runPiper(fakeRuntime, [...fakeRuntime.args, '--output-file', path.join(dir, 'f.wav')], { text: 'FAIL_NOW', timeoutMs: 20_000 }),
    ).rejects.not.toMatchObject({ message: expect.stringContaining('someone') });
    await expect(
      runPiper(fakeRuntime, [...fakeRuntime.args, '--output-file', path.join(dir, 'h.wav')], { text: 'HANG_NOW', timeoutMs: 1_500 }),
    ).rejects.toMatchObject({
      kind: 'timeout',
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    await expect(
      runPiper(fakeRuntime, [...fakeRuntime.args, '--output-file', path.join(dir, 'c.wav')], {
        text: 'HANG_NOW',
        timeoutMs: 20_000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ kind: 'cancelled' });
    await expect(
      runPiper({ command: path.join(dir, 'missing-piper.exe'), args: [] }, [], { text: 'x', timeoutMs: 5_000 }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/npm run setup:piper/),
    });
  });

  it('bounds concurrency and lets queued work be cancelled', async () => {
    const sem = new Semaphore(1);
    const release = await sem.acquire();
    const ac = new AbortController();
    const waiting = sem.acquire(ac.signal);
    expect(sem.pending).toBe(1);
    ac.abort();
    await expect(waiting).rejects.toMatchObject({ kind: 'cancelled' });
    expect(sem.pending).toBe(0);
    const next = sem.acquire();
    release();
    (await next)();
    expect(sem.running).toBe(0);
  });
});

describe('WAV validation', () => {
  it('computes duration from the header and rejects invalid audio', () => {
    expect(parseWavHeader(wav(2)).durationSeconds).toBeCloseTo(2, 3);
    expect(parseWavHeader(wav(1, { rate: 48000 })).sampleRate).toBe(48000);
    expect(() => parseWavHeader(Buffer.from('nope'))).toThrow(/too small/);
    expect(() => parseWavHeader(Buffer.alloc(100))).toThrow(/RIFF/);
    expect(() => parseWavHeader(wav(1, { format: 3 }))).toThrow(/PCM/);
  });
});

describe('PiperService', () => {
  it('discovers installed voices with licence metadata and flags broken ones', async () => {
    const s = service(piperHome());
    const voices = await s.listVoices();
    expect(voices).toHaveLength(1);
    expect(voices[0]).toMatchObject({ id: VOICE, status: 'ok', sampleRate: 22050, licenseClass: 'commercial', isDefault: true });
    const broken = service(piperHome({ badConfig: true }));
    expect((await broken.listVoices())[0]).toMatchObject({ status: 'invalid', problem: expect.stringMatching(/configuration is invalid/) });
    await expect(broken.resolveVoice(VOICE)).rejects.toMatchObject({ kind: 'validation' });
  });

  it('validates the voice selection, narration and installation', async () => {
    const s = service(piperHome());
    const out = path.join(s.opts.home, 'temp', 'x.wav');
    await expect(s.resolveVoice('../../etc/passwd')).rejects.toMatchObject({ kind: 'validation' });
    await expect(s.resolveVoice('en_US-ryan-medium')).rejects.toMatchObject({ message: expect.stringMatching(/not installed/) });
    await expect(
      s.synthesize({ text: ' \n ', voiceId: VOICE, speakingRate: 1, sentenceSilence: 0.2, volume: 1, outFile: out }),
    ).rejects.toMatchObject({
      message: 'Narration is empty',
    });
    await expect(
      s.synthesize({ text: 'word '.repeat(100), voiceId: VOICE, speakingRate: 1, sentenceSilence: 0.2, volume: 1, outFile: out }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/limit is 200/) });

    const missing = new PiperService({ ...s.opts, home: path.join(s.opts.home, 'nothing-here') });
    expect(missing.runtime()).toBeNull();
    await expect(
      missing.synthesize({ text: 'Hi', voiceId: VOICE, speakingRate: 1, sentenceSilence: 0.2, volume: 1, outFile: out }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/not installed.*npm run setup:piper/),
    });
    const disabled = new PiperService({ ...s.opts, enabled: false });
    disabled.useRuntimeForTests(fakeRuntime);
    await expect(
      disabled.synthesize({ text: 'Hi', voiceId: VOICE, speakingRate: 1, sentenceSilence: 0.2, volume: 1, outFile: out }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/disabled/),
    });
    for (const x of [s, missing, disabled]) x.close();
  });

  it('synthesises, measures duration and removes corrupted or empty output', async () => {
    const s = service(piperHome());
    const out = path.join(s.opts.home, 'temp', 'ok.wav');
    const r = await s.synthesize({
      text: 'One two three four',
      voiceId: '',
      speakingRate: 0.5,
      sentenceSilence: 0.2,
      volume: 1,
      outFile: out,
    });
    expect(r).toMatchObject({ voiceId: VOICE, sampleRate: 22050, channels: 1, characters: 18 });
    expect(r.durationSeconds).toBeCloseTo(4 * 0.3 * 2, 2); // length scale 2 at rate 0.5
    const bad = path.join(s.opts.home, 'temp', 'bad.wav');
    await expect(
      s.synthesize({ text: 'GARBAGE_NOW', voiceId: VOICE, speakingRate: 1, sentenceSilence: 0.2, volume: 1, outFile: bad }),
    ).rejects.toMatchObject({
      kind: 'validation',
    });
    expect(existsSync(bad)).toBe(false);
    const empty = path.join(s.opts.home, 'temp', 'empty.wav');
    await expect(
      s.synthesize({ text: 'EMPTY_NOW', voiceId: VOICE, speakingRate: 1, sentenceSilence: 0.2, volume: 1, outFile: empty }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/no audible audio/),
    });
    expect(existsSync(empty)).toBe(false);
    s.close();
  });

  it('serves previews only to their owner and rate-limits them', async () => {
    const s = service(piperHome());
    const p = await s.createPreview('user-a', {
      text: 'Preview text here',
      voiceId: VOICE,
      speakingRate: 1,
      sentenceSilence: 0.2,
      volume: 1,
    });
    expect(p.id).toMatch(/^[a-f0-9]{32}$/);
    expect(s.previewFile('user-a', p.id)).toBeTruthy();
    expect(s.previewFile('user-b', p.id)).toBeNull();
    expect(s.previewFile('user-a', '../../secret')).toBeNull();
    await expect(
      s.createPreview('user-a', { text: 'x'.repeat(201), voiceId: VOICE, speakingRate: 1, sentenceSilence: 0, volume: 1 }),
    ).rejects.toMatchObject({
      kind: 'validation',
    });
    for (let i = 0; i < 10; i++)
      await s.createPreview('user-c', { text: 'Hi', voiceId: VOICE, speakingRate: 1, sentenceSilence: 0, volume: 1 });
    await expect(
      s.createPreview('user-c', { text: 'Hi', voiceId: VOICE, speakingRate: 1, sentenceSilence: 0, volume: 1 }),
    ).rejects.toMatchObject({
      kind: 'rate_limit',
    });
    s.close();
  });

  it('installs voices only from the official catalogue with size + MD5 verification', async () => {
    const home = piperHome({ voice: false });
    const onnx = Buffer.alloc(1024 * 1024 + 7, 1);
    const cfg = Buffer.from(JSON.stringify(CONFIG));
    const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
    const voice = 'en_US-joe-medium';
    const base = 'en/en_US/joe/medium';
    const catalog = {
      [voice]: {
        files: {
          [`${base}/${voice}.onnx`]: { size_bytes: onnx.length, md5_digest: md5(onnx) },
          [`${base}/${voice}.onnx.json`]: { size_bytes: cfg.length, md5_digest: md5(cfg) },
        },
      },
    };
    const requested: string[] = [];
    let tamper = false;
    const fetchImpl = (async (url: string) => {
      requested.push(url);
      const u = String(url);
      const body = u.endsWith('voices.json')
        ? Buffer.from(JSON.stringify(catalog))
        : u.endsWith('.onnx')
          ? tamper
            ? Buffer.alloc(onnx.length, 2)
            : onnx
          : cfg;
      const res = new Response(body, { status: 200 });
      Object.defineProperty(res, 'url', { value: u.replace('huggingface.co', 'cdn-lfs.huggingface.co') });
      return res;
    }) as unknown as typeof fetch;
    const s = service(home, { fetchImpl });
    const r = await s.installVoice(voice);
    expect(r.voice).toMatchObject({ id: voice, status: 'ok' });
    expect(r.downloadedBytes).toBe(onnx.length + cfg.length);
    expect(requested.every((u) => u.startsWith('https://huggingface.co/rhasspy/piper-voices/resolve/main/'))).toBe(true);
    expect((await s.installVoice(voice)).alreadyInstalled).toBe(true);
    await expect(s.removeVoice(VOICE)).rejects.toMatchObject({ message: expect.stringMatching(/default voice/) });
    await s.removeVoice(voice);
    expect(existsSync(path.join(home.models, `${voice}.onnx`))).toBe(false);
    tamper = true;
    await expect(s.installVoice(voice)).rejects.toMatchObject({ message: expect.stringMatching(/MD5/) });
    expect(existsSync(path.join(home.models, `${voice}.onnx`))).toBe(false);
    expect(existsSync(path.join(home.models, `${voice}.onnx.part`))).toBe(false);
    await expect(s.installVoice('../evil')).rejects.toMatchObject({ kind: 'validation' });
    s.close();
  });
});

describe('Voiceover node provider selection', () => {
  const def = getNodeDefinition('audio.voiceover')!;

  it('needs no credential for Piper or demo, and keeps the Google TTS credential rule', () => {
    expect(credentialSpecFor(def, { provider: 'piper' })).toBeNull();
    expect(credentialSpecFor(def, { provider: 'demo' })).toBeNull();
    expect(credentialSpecFor(def, { provider: 'google_tts' })).toMatchObject({ providers: ['google_tts'], requiredInRealMode: true });
  });

  it('validates Piper config (voice id format, ranges) and keeps old Google configs valid', () => {
    expect(parseNodeConfig('audio.voiceover', { provider: 'piper', piperVoice: VOICE }).success).toBe(true);
    expect(parseNodeConfig('audio.voiceover', { provider: 'piper', piperVoice: '../x' }).success).toBe(false);
    expect(parseNodeConfig('audio.voiceover', { provider: 'piper', sentenceSilence: 5 }).success).toBe(false);
    expect(
      parseNodeConfig('audio.voiceover', {
        pitch: 0,
        provider: 'google_tts',
        voiceName: '',
        languageCode: 'en-US',
        speakingRate: 1,
        audioEncoding: 'MP3',
      }).success,
    ).toBe(true);
  });

  it('real-mode validation: Piper runs without a credential, Google TTS still requires one', () => {
    const wf = (provider: string) => ({
      nodes: [
        { id: 'manual', type: 'trigger.manual', position: { x: 0, y: 0 }, data: { config: {}, credentialId: null } },
        { id: 'voice', type: 'audio.voiceover', position: { x: 0, y: 0 }, data: { config: { provider }, credentialId: null } },
      ],
      edges: [{ id: 'e', source: 'manual', target: 'voice', sourceHandle: null, targetHandle: null }],
      settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 30 },
    });
    const codes = (p: string) => validateWorkflow(wf(p) as never, { demoMode: false }).issues.map((i: { code: string }) => i.code);
    expect(codes('piper')).not.toContain('CREDENTIAL_REQUIRED');
    expect(codes('google_tts')).toContain('CREDENTIAL_REQUIRED');
  });
});
