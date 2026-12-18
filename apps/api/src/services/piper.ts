import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  PIPER_PINNED_VERSION,
  PIPER_PYTHON_MODULE,
  PIPER_VOICES_BASE_URL,
  PIPER_VOICES_CATALOG_URL,
  type PiperRuntime,
  type VoiceLicenseClass,
  Semaphore,
  buildPiperArgs,
  catalogEntry,
  catalogFilesFor,
  isValidVoiceId,
  modelCardLicense,
  normalizeNarration,
  parseVoiceConfig,
  parseWavHeader,
  parseVoiceId,
  piperChildEnv,
  runPiper,
} from '@studio/provider-adapters';
import { StudioError } from '@studio/shared';

/**
 * Server-side Piper TTS service: resolves the local runtime, lists installed voices,
 * synthesises speech with bounded concurrency, serves short-lived previews and installs
 * voices from the official catalogue only. Absolute paths never leave this module.
 */

export interface PiperServiceOptions {
  enabled: boolean;
  home: string;
  modelsDir: string;
  executable: string;
  defaultVoice: string;
  timeoutMs: number;
  maxConcurrent: number;
  maxChars: number;
  fetchImpl?: typeof fetch;
}

export interface InstalledVoice {
  id: string;
  name: string;
  languageCode: string;
  languageName: string;
  accent: string;
  quality: string;
  sizeBytes: number;
  sampleRate: number | null;
  numSpeakers: number;
  license: string;
  licenseClass: VoiceLicenseClass;
  licenseNote: string;
  modelCard: string | null;
  status: 'ok' | 'invalid';
  problem: string | null;
  isDefault: boolean;
}

export interface SynthesisResult {
  voiceId: string;
  characters: number;
  durationSeconds: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  sizeBytes: number;
  elapsedMs: number;
}

export interface SynthesisRequest {
  text: string;
  voiceId: string;
  speakingRate: number;
  sentenceSilence: number;
  volume: number;
  outFile: string;
  signal?: AbortSignal;
}

interface PreviewEntry {
  ownerId: string;
  file: string;
  expiresAt: number;
  durationSeconds: number;
}

export const PREVIEW_MAX_CHARS = 600;
const PREVIEW_TTL_MS = 15 * 60_000;
const PREVIEW_RATE = { windowMs: 60_000, max: 10 };
const MAX_MODEL_BYTES = 300 * 1024 * 1024;
const VERSION_TTL_MS = 5 * 60_000;
const CATALOG_TTL_MS = 60 * 60_000;
const DOWNLOAD_HOSTS = /^(?:[a-z0-9-]+\.)*(?:huggingface\.co|hf\.co)$/;

const LANGUAGE_NAMES: Record<string, string> = { en: 'English', hi: 'Hindi', te: 'Telugu', de: 'German', es: 'Spanish', fr: 'French' };

export class PiperService {
  readonly limiter: Semaphore;
  private runtimeOverride: PiperRuntime | null = null;
  private versionCache: { value: string | null; at: number } | null = null;
  private catalogCache: { data: unknown; at: number } | null = null;
  private readonly previews = new Map<string, PreviewEntry>();
  private readonly previewHits = new Map<string, number[]>();
  private installing: string | null = null;
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(readonly opts: PiperServiceOptions) {
    this.limiter = new Semaphore(opts.maxConcurrent);
    this.sweepTimer = setInterval(() => void this.sweepPreviews(), 60_000);
    this.sweepTimer.unref();
  }

  get enabled(): boolean {
    return this.opts.enabled;
  }

  get defaultVoice(): string {
    return this.opts.defaultVoice;
  }

  get maxChars(): number {
    return this.opts.maxChars;
  }

  private get tempDir(): string {
    return path.join(this.opts.home, 'temp');
  }

  /** Tests only: run a fake Piper (e.g. a Node script) instead of the real runtime. */
  useRuntimeForTests(runtime: PiperRuntime | null): void {
    this.runtimeOverride = runtime;
    this.versionCache = null;
  }

  /** Where the runtime comes from, without exposing paths. */
  runtimeSource(): 'override' | 'PIPER_EXECUTABLE' | 'project venv' | 'none' {
    if (this.runtimeOverride) return 'override';
    if (this.opts.executable) return existsSync(this.opts.executable) ? 'PIPER_EXECUTABLE' : 'none';
    return this.venvPython() ? 'project venv' : 'none';
  }

  private venvPython(): string | null {
    const p =
      process.platform === 'win32'
        ? path.join(this.opts.home, 'venv', 'Scripts', 'python.exe')
        : path.join(this.opts.home, 'venv', 'bin', 'python');
    return existsSync(p) ? p : null;
  }

  runtime(): PiperRuntime | null {
    if (this.runtimeOverride) return this.runtimeOverride;
    const exe = this.opts.executable;
    if (exe) {
      if (!existsSync(exe)) return null;
      return /^python(3(\.\d+)?)?(\.exe)?$/i.test(path.basename(exe))
        ? { command: exe, args: ['-m', PIPER_PYTHON_MODULE] }
        : { command: exe, args: [] };
    }
    const py = this.venvPython();
    return py ? { command: py, args: ['-m', PIPER_PYTHON_MODULE] } : null;
  }

  /** Installed Piper version (`piper --version`), cached for 5 minutes. */
  async version(force = false): Promise<string | null> {
    if (!force && this.versionCache && Date.now() - this.versionCache.at < VERSION_TTL_MS) return this.versionCache.value;
    const rt = this.runtime();
    let value: string | null = null;
    if (rt) {
      // piper 1.8 has no --version flag: ask the Python package metadata when running through Python.
      const args =
        rt.args[0] === '-m'
          ? ['-I', '-c', "import importlib.metadata as m; print('piper', m.version('piper-tts'))"]
          : [...rt.args, '--version'];
      const out = await captureOutput(rt.command, args, 30_000).catch(() => '');
      value = /piper\s+v?(\d+\.\d+\.\d+)/i.exec(out)?.[1] ?? null;
    }
    this.versionCache = { value, at: Date.now() };
    return value;
  }

  async listVoices(): Promise<InstalledVoice[]> {
    const dir = this.opts.modelsDir;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const voices: InstalledVoice[] = [];
    for (const file of names) {
      if (!file.endsWith('.onnx')) continue;
      const id = file.slice(0, -'.onnx'.length);
      if (!isValidVoiceId(id)) continue;
      voices.push(await this.describeVoice(id));
    }
    return voices.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.id.localeCompare(b.id));
  }

  private async describeVoice(id: string): Promise<InstalledVoice> {
    const dir = this.opts.modelsDir;
    const cat = catalogEntry(id);
    const parsed = parseVoiceId(id)!;
    const sizeBytes = await stat(path.join(dir, `${id}.onnx`))
      .then((s) => s.size)
      .catch(() => 0);
    const card = await readFile(path.join(dir, `${id}.MODEL_CARD`), 'utf8')
      .then((t) => t.slice(0, 4000))
      .catch(() => null);
    let problem: string | null = null;
    let config: ReturnType<typeof parseVoiceConfig> | null = null;
    try {
      config = parseVoiceConfig(JSON.parse(await readFile(path.join(dir, `${id}.onnx.json`), 'utf8')));
    } catch (err) {
      problem = existsSync(path.join(dir, `${id}.onnx.json`))
        ? `Voice configuration is invalid (${err instanceof Error ? err.message : 'parse error'})`
        : 'Voice configuration file (.onnx.json) is missing';
    }
    if (!problem && sizeBytes < 1024 * 1024) problem = 'Model file is incomplete or corrupted';
    const lang = parsed.language;
    return {
      id,
      name: cat?.name ?? parsed.name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      languageCode: cat?.languageCode ?? `${parsed.language}_${parsed.region}`,
      languageName: cat?.languageName ?? config?.languageName ?? LANGUAGE_NAMES[lang] ?? lang,
      accent: cat?.accent ?? config?.country ?? parsed.region,
      quality: parsed.quality,
      sizeBytes,
      sampleRate: config?.sampleRate ?? null,
      numSpeakers: config?.numSpeakers ?? 1,
      license: cat?.license ?? (card ? modelCardLicense(card) : null) ?? 'Unknown — read the MODEL_CARD',
      licenseClass: cat?.licenseClass ?? 'unknown',
      licenseNote:
        cat?.licenseNote ?? 'Not reviewed by this application. Check the MODEL_CARD and its training chain before commercial use.',
      modelCard: card,
      status: problem ? 'invalid' : 'ok',
      problem,
      isDefault: id === this.opts.defaultVoice,
    };
  }

  /** Validate a voice id against the installed, valid models and return its files. */
  async resolveVoice(voiceId: string): Promise<{ id: string; modelPath: string; configPath: string; sampleRate: number }> {
    const id = voiceId || this.opts.defaultVoice;
    if (!isValidVoiceId(id)) throw new StudioError('validation', 'Unknown Piper voice id');
    const modelPath = path.join(this.opts.modelsDir, `${id}.onnx`);
    if (path.dirname(modelPath) !== path.resolve(this.opts.modelsDir)) throw new StudioError('validation', 'Unknown Piper voice id');
    if (!existsSync(modelPath))
      throw new StudioError(
        'validation',
        `Piper voice "${id}" is not installed. Install it in Integrations → Piper TTS → Manage voices, or run: npm run setup:piper -- -Voices ${id}`,
      );
    const voice = await this.describeVoice(id);
    if (voice.status !== 'ok') throw new StudioError('validation', `Piper voice "${id}" cannot be used: ${voice.problem}`);
    return { id, modelPath, configPath: `${modelPath}.json`, sampleRate: voice.sampleRate ?? 22050 };
  }

  private assertReady(): PiperRuntime {
    if (!this.opts.enabled) throw new StudioError('validation', 'Piper TTS is disabled on this server (PIPER_ENABLED=false)');
    const rt = this.runtime();
    if (!rt)
      throw new StudioError(
        'validation',
        'Piper TTS is not installed. Run "npm run setup:piper" in the project folder (see docs/piper-tts-setup.md), then try again.',
      );
    return rt;
  }

  /** Synthesise one utterance to a WAV file. Validates input, bounds concurrency and checks the output. */
  async synthesize(req: SynthesisRequest): Promise<SynthesisResult> {
    const rt = this.assertReady();
    const text = normalizeNarration(req.text);
    if (!text) throw new StudioError('validation', 'Narration is empty');
    if (text.length > this.opts.maxChars)
      throw new StudioError(
        'validation',
        `Narration is ${text.length} characters; the limit is ${this.opts.maxChars} per scene (PIPER_MAX_CHARS)`,
      );
    const voice = await this.resolveVoice(req.voiceId);
    const release = await this.limiter.acquire(req.signal);
    try {
      await mkdir(path.dirname(req.outFile), { recursive: true });
      const args = buildPiperArgs(rt, {
        modelPath: voice.modelPath,
        configPath: voice.configPath,
        outFile: req.outFile,
        speakingRate: req.speakingRate,
        sentenceSilence: req.sentenceSilence,
        volume: req.volume,
      });
      const { elapsedMs } = await runPiper(rt, args, {
        text,
        timeoutMs: this.opts.timeoutMs,
        env: piperChildEnv(),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      const buf = await readFile(req.outFile).catch(() => {
        throw new StudioError('internal', 'Piper finished but wrote no audio file');
      });
      const wav = parseWavHeader(buf);
      if (wav.durationSeconds < 0.05) throw new StudioError('validation', 'Piper produced no audible audio');
      return {
        voiceId: voice.id,
        characters: text.length,
        durationSeconds: wav.durationSeconds,
        sampleRate: wav.sampleRate,
        channels: wav.channels,
        bitsPerSample: wav.bitsPerSample,
        sizeBytes: buf.length,
        elapsedMs,
      };
    } catch (err) {
      await rm(req.outFile, { force: true }).catch(() => undefined);
      throw err;
    } finally {
      release();
    }
  }

  // ---------------------------------------------------------------- previews

  async createPreview(
    ownerId: string,
    req: Omit<SynthesisRequest, 'outFile' | 'signal'>,
  ): Promise<{ id: string; durationSeconds: number; sampleRate: number; voiceId: string; elapsedMs: number; characters: number }> {
    if (normalizeNarration(req.text).length > Math.min(PREVIEW_MAX_CHARS, this.opts.maxChars))
      throw new StudioError('validation', `Preview text is limited to ${Math.min(PREVIEW_MAX_CHARS, this.opts.maxChars)} characters`);
    const now = Date.now();
    const hits = (this.previewHits.get(ownerId) ?? []).filter((t) => now - t < PREVIEW_RATE.windowMs);
    if (hits.length >= PREVIEW_RATE.max)
      throw new StudioError('rate_limit', 'Too many voice previews; wait a minute and try again', { retryAfterMs: PREVIEW_RATE.windowMs });
    hits.push(now);
    this.previewHits.set(ownerId, hits);
    await this.sweepPreviews();
    const id = randomBytes(16).toString('hex');
    const file = path.join(this.tempDir, 'previews', `${id}.wav`);
    const result = await this.synthesize({ ...req, outFile: file });
    this.previews.set(id, { ownerId, file, expiresAt: Date.now() + PREVIEW_TTL_MS, durationSeconds: result.durationSeconds });
    return {
      id,
      durationSeconds: result.durationSeconds,
      sampleRate: result.sampleRate,
      voiceId: result.voiceId,
      elapsedMs: result.elapsedMs,
      characters: result.characters,
    };
  }

  /** The preview file for its owner, or null (unknown, expired or someone else's). */
  previewFile(ownerId: string, id: string): string | null {
    if (!/^[a-f0-9]{32}$/.test(id)) return null;
    const p = this.previews.get(id);
    if (!p || p.ownerId !== ownerId || p.expiresAt < Date.now() || !existsSync(p.file)) return null;
    return p.file;
  }

  async sweepPreviews(): Promise<void> {
    const now = Date.now();
    for (const [id, p] of this.previews) {
      if (p.expiresAt < now) {
        this.previews.delete(id);
        await rm(p.file, { force: true }).catch(() => undefined);
      }
    }
    // Files left over from a previous process (the in-memory index is gone after a restart).
    const dir = path.join(this.tempDir, 'previews');
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const f of files) {
      const full = path.join(dir, f);
      const s = await stat(full).catch(() => null);
      if (s && now - s.mtimeMs > PREVIEW_TTL_MS) await rm(full, { force: true }).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- voice management

  private async fetchCatalog(): Promise<unknown> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS) return this.catalogCache.data;
    const f = this.opts.fetchImpl ?? fetch;
    const res = await f(PIPER_VOICES_CATALOG_URL, { signal: AbortSignal.timeout(30_000) }).catch(() => {
      throw new StudioError('network', 'Could not reach the Piper voice catalogue (huggingface.co)');
    });
    if (!res.ok) throw new StudioError('provider', `Piper voice catalogue returned HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > 10 * 1024 * 1024) throw new StudioError('validation', 'Piper voice catalogue is unexpectedly large');
    const data = JSON.parse(text) as unknown;
    this.catalogCache = { data, at: Date.now() };
    return data;
  }

  /**
   * Download a voice from the official repository, verifying size and MD5 against the
   * official voices.json (the catalogue publishes MD5 digests, not SHA-256).
   */
  async installVoice(voiceId: string): Promise<{ voice: InstalledVoice; downloadedBytes: number; alreadyInstalled: boolean }> {
    if (!isValidVoiceId(voiceId)) throw new StudioError('validation', 'Invalid voice id');
    if (this.installing) throw new StudioError('conflict', `Voice ${this.installing} is already being installed`);
    this.installing = voiceId;
    try {
      const files = catalogFilesFor(await this.fetchCatalog(), voiceId);
      if (files.onnx.sizeBytes > MAX_MODEL_BYTES) throw new StudioError('validation', 'Voice model exceeds the 300 MB limit');
      await mkdir(this.opts.modelsDir, { recursive: true });
      const plan: [typeof files.onnx, string][] = [
        [files.onnx, `${voiceId}.onnx`],
        [files.config, `${voiceId}.onnx.json`],
        ...(files.card ? [[files.card, `${voiceId}.MODEL_CARD`] as [typeof files.onnx, string]] : []),
      ];
      let downloaded = 0;
      for (const [file, name] of plan) {
        const dest = path.join(this.opts.modelsDir, name);
        if (await fileMatches(dest, file.sizeBytes, file.md5)) continue;
        downloaded += await this.download(file.path, dest, file.sizeBytes, file.md5);
      }
      const voice = await this.describeVoice(voiceId);
      if (voice.status !== 'ok') throw new StudioError('validation', `Installed voice is not usable: ${voice.problem}`);
      return { voice, downloadedBytes: downloaded, alreadyInstalled: downloaded === 0 };
    } finally {
      this.installing = null;
    }
  }

  private async download(catalogPath: string, dest: string, size: number, md5: string): Promise<number> {
    const f = this.opts.fetchImpl ?? fetch;
    const url = PIPER_VOICES_BASE_URL + catalogPath.split('/').map(encodeURIComponent).join('/');
    const res = await f(url, { redirect: 'follow', signal: AbortSignal.timeout(20 * 60_000) }).catch(() => {
      throw new StudioError('network', 'Voice download failed (network)');
    });
    if (!res.ok || !res.body) throw new StudioError('provider', `Voice download failed (HTTP ${res.status})`);
    const finalHost = res.url ? new URL(res.url).hostname : 'huggingface.co';
    if (!DOWNLOAD_HOSTS.test(finalHost)) throw new StudioError('validation', 'Voice download was redirected to an unapproved host');
    const part = `${dest}.part`;
    const hash = createHash('md5');
    let bytes = 0;
    try {
      const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>);
      body.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > size) body.destroy(new StudioError('validation', 'Voice download is larger than the catalogue says'));
        hash.update(chunk);
      });
      await pipeline(body, createWriteStream(part));
      if (bytes !== size) throw new StudioError('validation', `Voice download is incomplete (${bytes} of ${size} bytes)`);
      if (hash.digest('hex') !== md5) throw new StudioError('validation', 'Voice download failed the MD5 checksum');
      await rename(part, dest);
      return bytes;
    } catch (err) {
      await rm(part, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async removeVoice(voiceId: string): Promise<void> {
    if (!isValidVoiceId(voiceId)) throw new StudioError('validation', 'Invalid voice id');
    if (voiceId === this.opts.defaultVoice)
      throw new StudioError('validation', 'This is the default voice (PIPER_DEFAULT_VOICE). Change the default before removing it.');
    if (!existsSync(path.join(this.opts.modelsDir, `${voiceId}.onnx`))) throw new StudioError('not_found', 'Voice is not installed');
    for (const suffix of ['.onnx', '.onnx.json', '.MODEL_CARD'])
      await rm(path.join(this.opts.modelsDir, `${voiceId}${suffix}`), { force: true });
  }

  /** Scratch file for a test synthesis. */
  testFile(): string {
    return path.join(this.tempDir, `test-${randomBytes(8).toString('hex')}.wav`);
  }

  busy(): { running: number; queued: number } {
    return { running: this.limiter.running, queued: this.limiter.pending };
  }

  close(): void {
    clearInterval(this.sweepTimer);
  }
}

async function fileMatches(file: string, size: number, md5: string): Promise<boolean> {
  const s = await stat(file).catch(() => null);
  if (!s || s.size !== size) return false;
  const hash = createHash('md5');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex') === md5;
}

/** Run a short command (no shell) and return stdout+stderr. */
function captureOutput(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, env: piperChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new StudioError('timeout', 'Piper did not respond'));
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-2000)));
    child.stderr.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-2000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

export { PIPER_PINNED_VERSION };
