import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { StudioError } from '@studio/shared';
import { env } from '../config/env.js';

/**
 * FFmpeg/FFprobe wrappers. Processes are spawned with argument arrays (never
 * through a shell) so no user or model text can be interpreted as a command.
 * Free text that must reach filters (titles, captions) is written to files and
 * referenced with textfile=/subtitles= relative to the working directory.
 */

const require = createRequire(import.meta.url);

export function ffmpegPath(): string {
  const configured = env().FFMPEG_PATH;
  if (configured) return configured;
  const bundled = require('ffmpeg-static') as string | null;
  if (bundled && existsSync(bundled)) return bundled;
  return 'ffmpeg';
}

export function ffprobePath(): string {
  const configured = env().FFPROBE_PATH;
  if (configured) return configured;
  const bundled = (require('ffprobe-static') as { path: string }).path;
  if (bundled && existsSync(bundled)) return bundled;
  return 'ffprobe';
}

export interface RunOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Expected output duration, used to convert progress time into a 0..1 fraction. */
  expectedDurationSeconds?: number;
  onProgress?: (fraction: number) => void;
}

export async function runFfmpeg(args: string[], opts: RunOptions): Promise<void> {
  const fullArgs = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', ...args];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath(), fullArgs, { cwd: opts.cwd, windowsHide: true, shell: false });
    let stderr = '';
    let stdoutBuf = '';
    const timer = setTimeout(
      () => {
        child.kill('SIGKILL');
        reject(new StudioError('timeout', 'FFmpeg timed out'));
      },
      opts.timeoutMs ?? 30 * 60_000,
    );
    const onAbort = () => {
      child.kill('SIGKILL');
      reject(new StudioError('cancelled', 'Rendering cancelled'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d: Buffer) => {
      stdoutBuf += d.toString();
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m?.[1] && opts.onProgress && opts.expectedDurationSeconds) {
          const seconds = Number(m[1]) / 1_000_000;
          opts.onProgress(Math.max(0, Math.min(1, seconds / opts.expectedDurationSeconds)));
        }
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(new StudioError('internal', `Could not start FFmpeg (${err.message}). Set FFMPEG_PATH or install ffmpeg.`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve();
      else
        reject(
          new StudioError(
            'internal',
            `FFmpeg failed (exit ${code}): ${stderr.trim().split('\n').slice(-3).join(' | ') || 'no error output'}`,
          ),
        );
    });
  });
}

export interface ProbeResult {
  durationSeconds: number;
  sizeBytes: number;
  formatName: string;
  video?: { codec: string; width: number; height: number; fps: number; pixFmt?: string };
  audio?: { codec: string; sampleRate: number; channels: number };
}

export async function probe(file: string): Promise<ProbeResult> {
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(ffprobePath(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
      windowsHide: true,
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => reject(new StudioError('internal', `Could not start FFprobe (${err.message})`)));
    child.on('close', (code) =>
      code === 0 ? resolve(stdout) : reject(new StudioError('validation', `FFprobe could not read file: ${stderr.trim().slice(0, 300)}`)),
    );
  });
  const data = JSON.parse(out) as {
    format?: { duration?: string; size?: string; format_name?: string };
    streams?: {
      codec_type: string;
      codec_name: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      pix_fmt?: string;
      sample_rate?: string;
      channels?: number;
      duration?: string;
    }[];
  };
  const v = data.streams?.find((s) => s.codec_type === 'video');
  const a = data.streams?.find((s) => s.codec_type === 'audio');
  const [num, den] = (v?.r_frame_rate ?? '0/1').split('/').map(Number);
  return {
    durationSeconds: Number(data.format?.duration ?? v?.duration ?? a?.duration ?? 0),
    sizeBytes: Number(data.format?.size ?? 0),
    formatName: data.format?.format_name ?? '',
    ...(v
      ? {
          video: {
            codec: v.codec_name,
            width: v.width ?? 0,
            height: v.height ?? 0,
            fps: den ? (num ?? 0) / den : 0,
            ...(v.pix_fmt ? { pixFmt: v.pix_fmt } : {}),
          },
        }
      : {}),
    ...(a ? { audio: { codec: a.codec_name, sampleRate: Number(a.sample_rate ?? 0), channels: a.channels ?? 0 } } : {}),
  };
}

const FONT_CANDIDATES = [
  'C:/Windows/Fonts/arialbd.ttf',
  'C:/Windows/Fonts/arial.ttf',
  'C:/Windows/Fonts/segoeui.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/Library/Fonts/Arial.ttf',
];

export function resolveFontFile(): string {
  const configured = env().FONT_FILE;
  if (configured && existsSync(configured)) return configured;
  const found = FONT_CANDIDATES.find((f) => existsSync(f));
  if (!found) throw new StudioError('internal', 'No TrueType font found for text overlays. Set FONT_FILE to a .ttf file.');
  return found;
}

/** Copy the font into the working directory so filters can reference it by a relative, escape-free name. */
export async function stageFont(workDir: string): Promise<string> {
  const dest = path.join(workDir, 'font.ttf');
  if (!existsSync(dest)) await copyFile(resolveFontFile(), dest);
  return 'font.ttf';
}

/** Hex "#RRGGBB" to FFmpeg "0xRRGGBB". */
export function ffColor(hex: string, alpha?: number): string {
  const c = `0x${hex.replace('#', '')}`;
  return alpha === undefined ? c : `${c}@${alpha}`;
}
