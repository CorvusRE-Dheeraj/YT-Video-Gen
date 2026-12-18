import { spawn } from 'node:child_process';
import { StudioError } from '@studio/shared';

/**
 * Piper TTS: free, local neural text-to-speech (https://github.com/OHF-Voice/piper1-gpl).
 *
 * Pinned to piper-tts 1.8.0 (PyPI, 2026-09-04; win_amd64 abi3 wheel, Python >= 3.9;
 * onnxruntime 1.32.0 ships cp311-cp314 Windows wheels). Verified on 2026-12-08 with
 * `python -m piper --help` for 1.8.0 and 1.9.0 (the flags used here are identical):
 *   -m/--model MODEL  -c/--config CONFIG  -f/--output-file FILE  --length-scale
 *   --sentence-silence  --volume  --no-normalize  -s/--speaker
 * 1.9.0 (2026-12-03) is not used: Windows Smart App Control blocks its unsigned
 * espeakbridge.pyd (no reputation yet) while 1.8.0's is allowed. `python -m piper`
 * works with both (1.9.0 renamed the module to piper_tts but keeps the alias).
 * With no -i and no positional text, piper reads the text from stdin (one utterance per
 * line). The narration is therefore always written to stdin and never placed on the
 * command line, so it cannot be interpreted as arguments or shell syntax.
 *
 * The Piper engine is GPL-3.0-or-later and runs as a separate process (it is not linked
 * into this application). Voice models carry their own licences — see PIPER_VOICE_CATALOG.
 */

export const PIPER_PINNED_VERSION = '1.8.0';

/** Python module run as python -m <module>. */
export const PIPER_PYTHON_MODULE = 'piper';

/** Official voice repository (Hugging Face rhasspy/piper-voices). The only approved download source. */
export const PIPER_VOICES_BASE_URL = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
export const PIPER_VOICES_CATALOG_URL = `${PIPER_VOICES_BASE_URL}voices.json`;

/** Commercially safe, public-domain voice trained from scratch (MODEL_CARD verified 2026-12-08). */
export const PIPER_DEFAULT_VOICE = 'en_US-ljspeech-medium';

/** Upper bounds for synthesis parameters exposed in the UI (mapped onto Piper's CLI flags). */
export const PIPER_LIMITS = {
  speakingRate: { min: 0.5, max: 2 },
  sentenceSilence: { min: 0, max: 2 },
  volume: { min: 0.1, max: 3 },
} as const;

const VOICE_ID = /^([a-z]{2,3})_([A-Z]{2})-([a-z0-9_]{1,40})-(x_low|low|medium|high)$/;

export function isValidVoiceId(id: string): boolean {
  return VOICE_ID.test(id);
}

export function parseVoiceId(id: string): { language: string; region: string; name: string; quality: string } | null {
  const m = VOICE_ID.exec(id);
  if (!m) return null;
  return { language: m[1]!, region: m[2]!, name: m[3]!, quality: m[4]! };
}

export type VoiceLicenseClass = 'commercial' | 'attribution' | 'non_commercial' | 'unknown';

export interface PiperCatalogEntry {
  id: string;
  /** Speaker name as shown in the UI. */
  name: string;
  languageCode: string;
  languageName: string;
  accent: string;
  quality: 'x_low' | 'low' | 'medium' | 'high';
  gender: 'female' | 'male';
  /** Size of the .onnx file in bytes, from the official voices.json. */
  sizeBytes: number;
  license: string;
  licenseClass: VoiceLicenseClass;
  licenseNote: string;
}

/**
 * Reviewed voices. Licences come from each voice's MODEL_CARD and Piper's docs/LICENSING.md
 * and docs/COMMERCIAL_USE.md (read 2026-12-08). This is not legal advice: the MODEL_CARD
 * of the installed copy is authoritative and is shown next to each installed voice.
 */
export const PIPER_VOICE_CATALOG: readonly PiperCatalogEntry[] = [
  {
    id: 'en_US-ljspeech-medium',
    name: 'LJSpeech',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'female',
    sizeBytes: 63_531_379,
    license: 'Public domain (LJ Speech dataset; trained from scratch)',
    licenseClass: 'commercial',
    licenseNote: 'Listed in Piper’s commercial-use list. Recommended default.',
  },
  {
    id: 'en_US-kristin-medium',
    name: 'Kristin',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'female',
    sizeBytes: 63_531_379,
    license: 'Public domain (LibriVox recordings; trained from scratch)',
    licenseClass: 'commercial',
    licenseNote: 'Listed in Piper’s commercial-use list.',
  },
  {
    id: 'en_US-norman-medium',
    name: 'Norman',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'male',
    sizeBytes: 63_531_379,
    license: 'Public domain (LibriVox recordings; trained from scratch)',
    licenseClass: 'commercial',
    licenseNote: 'Listed in Piper’s commercial-use list.',
  },
  {
    id: 'en_US-john-medium',
    name: 'John',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'male',
    sizeBytes: 63_531_379,
    license: 'Public domain (LibriVox recordings; fine-tuned from Kristin)',
    licenseClass: 'commercial',
    licenseNote: 'Listed in Piper’s commercial-use list.',
  },
  {
    id: 'en_US-joe-medium',
    name: 'Joe',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'male',
    sizeBytes: 63_221_984,
    license: 'CC0 (fine-tuned from the CC0 rdh base)',
    licenseClass: 'commercial',
    licenseNote: 'Listed in Piper’s commercial-use list. Requires Piper 1.5+.',
  },
  {
    id: 'en_US-mike-medium',
    name: 'Mike',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'male',
    sizeBytes: 63_221_984,
    license: 'CC0 (fine-tuned from the CC0 rdh base)',
    licenseClass: 'commercial',
    licenseNote: 'Listed in Piper’s commercial-use list. Requires Piper 1.5+.',
  },
  {
    id: 'en_US-kathleen-medium',
    name: 'Kathleen',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'female',
    sizeBytes: 63_221_984,
    license: 'CC0 dataset; base model hifi_tts_92 is CC BY 4.0',
    licenseClass: 'attribution',
    licenseNote: 'Commercial use allowed with attribution to the Hi-Fi TTS dataset (CC BY 4.0).',
  },
  {
    id: 'en_GB-cori-high',
    name: 'Cori',
    languageCode: 'en_GB',
    languageName: 'English',
    accent: 'Great Britain',
    quality: 'high',
    gender: 'female',
    sizeBytes: 114_219_352,
    license: 'Public domain (LibriVox recordings; trained from scratch)',
    licenseClass: 'commercial',
    licenseNote: 'Listed in Piper’s commercial-use list. Larger, slower high-quality model.',
  },
  {
    id: 'en_GB-alba-medium',
    name: 'Alba',
    languageCode: 'en_GB',
    languageName: 'English',
    accent: 'Great Britain',
    quality: 'medium',
    gender: 'female',
    sizeBytes: 63_221_984,
    license: 'CC BY 4.0 (dataset and hifi_tts_92 base)',
    licenseClass: 'attribution',
    licenseNote: 'Commercial use allowed with attribution (CC BY 4.0).',
  },
  {
    id: 'en_US-lessac-medium',
    name: 'Lessac',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'female',
    sizeBytes: 63_201_294,
    license: 'Lessac Blizzard 2013 corpus licence',
    licenseClass: 'non_commercial',
    licenseNote: 'Research and exploration only; commercial use of the synthesised speech is excluded.',
  },
  {
    id: 'en_US-ryan-medium',
    name: 'Ryan',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'male',
    sizeBytes: 63_221_984,
    license: 'CC BY-NC-SA 4.0',
    licenseClass: 'non_commercial',
    licenseNote: 'Non-commercial use only.',
  },
  {
    id: 'en_US-amy-medium',
    name: 'Amy',
    languageCode: 'en_US',
    languageName: 'English',
    accent: 'United States',
    quality: 'medium',
    gender: 'female',
    sizeBytes: 63_221_984,
    license: 'Undocumented (Mimic 3 recordings)',
    licenseClass: 'unknown',
    licenseNote: 'The recordings have no documented licence; not cleared for commercial use.',
  },
  {
    id: 'en_GB-alan-medium',
    name: 'Alan',
    languageCode: 'en_GB',
    languageName: 'English',
    accent: 'Great Britain',
    quality: 'medium',
    gender: 'male',
    sizeBytes: 63_221_984,
    license: 'All rights reserved (Mycroft AI, 2022)',
    licenseClass: 'non_commercial',
    licenseNote: 'Not licensed for commercial use.',
  },
];

export function catalogEntry(id: string): PiperCatalogEntry | undefined {
  return PIPER_VOICE_CATALOG.find((v) => v.id === id);
}

/** Parsed `<voice>.onnx.json` (only the fields the application uses). */
export interface PiperVoiceConfig {
  sampleRate: number;
  numSpeakers: number;
  languageCode: string | null;
  languageName: string | null;
  country: string | null;
  quality: string | null;
  piperVersion: string | null;
}

export function parseVoiceConfig(raw: unknown): PiperVoiceConfig {
  if (!raw || typeof raw !== 'object') throw new StudioError('validation', 'Voice configuration is not a JSON object');
  const o = raw as Record<string, unknown>;
  const audio = (o.audio ?? {}) as Record<string, unknown>;
  const lang = (o.language ?? {}) as Record<string, unknown>;
  const sampleRate = Number(audio.sample_rate);
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96_000)
    throw new StudioError('validation', 'Voice configuration has no valid audio.sample_rate');
  const str = (v: unknown) => (typeof v === 'string' && v.length < 100 ? v : null);
  return {
    sampleRate,
    numSpeakers: Number.isInteger(o.num_speakers) ? Number(o.num_speakers) : 1,
    languageCode: str(lang.code),
    languageName: str(lang.name_english),
    country: str(lang.country_english),
    quality: str(audio.quality),
    piperVersion: str(o.piper_version),
  };
}

/** How Piper is started: an executable plus fixed leading arguments (e.g. python + `-m piper_tts`). */
export interface PiperRuntime {
  command: string;
  args: readonly string[];
}

export interface PiperSynthesisOptions {
  modelPath: string;
  configPath: string;
  outFile: string;
  /** 1 = the voice's natural speed. Mapped to --length-scale (= 1 / rate). */
  speakingRate: number;
  /** Seconds of silence after each sentence. */
  sentenceSilence: number;
  /** Volume multiplier (Piper peak-normalises first, then applies this). */
  volume: number;
  speaker?: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));

/** Pure: the argument vector passed to spawn(). Never contains narration text. */
export function buildPiperArgs(runtime: PiperRuntime, o: PiperSynthesisOptions): string[] {
  const rate = clamp(o.speakingRate, PIPER_LIMITS.speakingRate.min, PIPER_LIMITS.speakingRate.max);
  const args = [
    ...runtime.args,
    '--model',
    o.modelPath,
    '--config',
    o.configPath,
    '--output-file',
    o.outFile,
    '--length-scale',
    (1 / rate).toFixed(3),
    '--sentence-silence',
    clamp(o.sentenceSilence, PIPER_LIMITS.sentenceSilence.min, PIPER_LIMITS.sentenceSilence.max).toFixed(2),
    '--volume',
    clamp(o.volume, PIPER_LIMITS.volume.min, PIPER_LIMITS.volume.max).toFixed(2),
  ];
  if (o.speaker !== undefined && Number.isInteger(o.speaker) && o.speaker > 0) args.push('--speaker', String(o.speaker));
  return args;
}

/**
 * Narration as Piper input: printable text on a single line (Piper splits sentences
 * itself). Control characters are removed; the result is written to stdin as UTF-8.
 */
export function normalizeNarration(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    out += c < 32 || c === 127 || (c >= 0x80 && c < 0xa0) || c === 0x2028 || c === 0x2029 ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Minimal child environment: Piper needs no secrets, so database URLs, API keys and
 * other variables of this process are not passed on.
 */
export function piperChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = ['SYSTEMROOT', 'SystemRoot', 'WINDIR', 'PATH', 'Path', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL'];
  const out: NodeJS.ProcessEnv = {};
  for (const k of keep) if (source[k] !== undefined) out[k] = source[k];
  return { ...out, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' };
}

/** Last lines of Piper's stderr with absolute paths removed, safe to show in logs and the UI. */
export function sanitizePiperStderr(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' | ');
  return lines
    .replace(/[A-Za-z]:[\\/][^\s"'|]*/g, '<path>')
    .replace(/(^|[\s"'(])\/[^\s"'|]+/g, '$1<path>')
    .slice(0, 400);
}

export interface RunPiperOptions {
  text: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

/** Spawn Piper (no shell), write the text to stdin, and wait. Kills the process on timeout or abort. */
export function runPiper(runtime: PiperRuntime, args: string[], o: RunPiperOptions): Promise<{ elapsedMs: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new StudioError('cancelled', 'Voiceover cancelled'));
    let settled = false;
    let stderr = '';
    const child = spawn(runtime.command, args, {
      shell: false,
      windowsHide: true,
      env: o.env ?? piperChildEnv(),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let killedWith: StudioError | null = null;
    let killFallback: NodeJS.Timeout | undefined;
    const finish = (err: StudioError | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killFallback);
      o.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ elapsedMs: Date.now() - started });
    };
    // Report a timeout/cancellation only once the process has exited, so its output file is
    // no longer locked (Windows) and the caller can delete it.
    const kill = (err: StudioError) => {
      if (killedWith || settled) return;
      killedWith = err;
      child.kill('SIGKILL');
      killFallback = setTimeout(() => finish(err), 5_000);
    };
    const timer = setTimeout(
      () => kill(new StudioError('timeout', `Piper did not finish within ${Math.round(o.timeoutMs / 1000)} s`)),
      o.timeoutMs,
    );
    const onAbort = () => kill(new StudioError('cancelled', 'Voiceover cancelled'));
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-4000);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(
        new StudioError(
          'internal',
          err.code === 'ENOENT'
            ? 'Piper could not be started (runtime not found). Run "npm run setup:piper".'
            : `Piper could not be started (${err.code ?? 'error'})`,
        ),
      );
    });
    child.on('close', (code) => {
      if (killedWith) finish(killedWith);
      else if (code === 0) finish(null);
      else
        finish(
          new StudioError('internal', `Piper exited with code ${code ?? 'null'}: ${sanitizePiperStderr(stderr) || 'no error output'}`),
        );
    });
    child.stdin.on('error', () => undefined); // EPIPE if the process died early; reported via 'close'.
    child.stdin.end(`${o.text}\n`, 'utf8');
  });
}

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: number;
  durationSeconds: number;
}

/** Validate a PCM WAV header and compute its duration. Throws `validation` for anything else. */
export function parseWavHeader(buf: Buffer): WavInfo {
  const bad = (why: string) => new StudioError('validation', `Piper produced an invalid WAV file (${why})`);
  if (buf.length < 44) throw bad('file too small');
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw bad('missing RIFF/WAVE header');
  let off = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      if (body + 16 > buf.length) throw bad('truncated fmt chunk');
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!fmt) throw bad('data before fmt');
      if (fmt.format !== 1 && fmt.format !== 0xfffe) throw bad('not PCM');
      if (fmt.channels < 1 || fmt.channels > 8 || fmt.sampleRate < 8000 || fmt.sampleRate > 192_000 || ![8, 16, 24, 32].includes(fmt.bits))
        throw bad('unsupported format');
      // Streaming writers may leave the size field at 0 / 0xFFFFFFFF: use what is actually present.
      const available = buf.length - body;
      const dataBytes = size === 0 || size > available ? available : size;
      const bytesPerSecond = fmt.sampleRate * fmt.channels * (fmt.bits / 8);
      return {
        sampleRate: fmt.sampleRate,
        channels: fmt.channels,
        bitsPerSample: fmt.bits,
        dataBytes,
        durationSeconds: dataBytes / bytesPerSecond,
      };
    }
    off = body + size + (size % 2);
  }
  throw bad('no data chunk');
}

/** Counting semaphore with abortable waits; bounds concurrent Piper processes (CPU/RAM heavy). */
export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly max: number) {}

  get pending(): number {
    return this.waiters.length;
  }

  get running(): number {
    return this.active;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new StudioError('cancelled', 'Voiceover cancelled');
    if (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const i = this.waiters.indexOf(wake);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new StudioError('cancelled', 'Voiceover cancelled'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(wake);
      });
    } else {
      this.active++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    };
  }
}

/** A file of the official catalogue (voices.json `files` map) — path validated before use. */
export interface CatalogFile {
  path: string;
  sizeBytes: number;
  md5: string;
}

const CATALOG_PATH = /^[a-z]{2,3}\/[a-z]{2,3}_[A-Z]{2}\/[a-z0-9_]{1,40}\/(x_low|low|medium|high)\/[A-Za-z0-9_.-]{1,80}$/;

/** Extract the .onnx, .onnx.json and MODEL_CARD entries for one voice from voices.json. */
export function catalogFilesFor(catalog: unknown, voiceId: string): { onnx: CatalogFile; config: CatalogFile; card: CatalogFile | null } {
  if (!isValidVoiceId(voiceId)) throw new StudioError('validation', 'Invalid voice id');
  const entry = (catalog as Record<string, { files?: Record<string, { size_bytes?: number; md5_digest?: string }> }> | null)?.[voiceId];
  if (!entry?.files) throw new StudioError('not_found', `Voice ${voiceId} is not in the official Piper voice catalogue`);
  const pick = (suffix: string): CatalogFile | null => {
    const hit = Object.entries(entry.files!).find(([p]) => p.endsWith(suffix));
    if (!hit) return null;
    const [p, meta] = hit;
    if (!CATALOG_PATH.test(p) || p.includes('..')) throw new StudioError('validation', 'Unexpected file path in the voice catalogue');
    if (!Number.isInteger(meta.size_bytes) || !/^[a-f0-9]{32}$/.test(meta.md5_digest ?? ''))
      throw new StudioError('validation', 'Voice catalogue entry has no size or checksum');
    return { path: p, sizeBytes: meta.size_bytes!, md5: meta.md5_digest! };
  };
  const onnx = pick(`${voiceId}.onnx`);
  const config = pick(`${voiceId}.onnx.json`);
  if (!onnx || !config) throw new StudioError('validation', `Voice ${voiceId} is missing model files in the catalogue`);
  return { onnx, config, card: pick('MODEL_CARD') };
}

/** Pull the dataset licence line out of a MODEL_CARD. */
export function modelCardLicense(card: string): string | null {
  const m = /^\*\s*License:\s*(.+)$/im.exec(card);
  return m?.[1]?.trim().slice(0, 300) ?? null;
}
