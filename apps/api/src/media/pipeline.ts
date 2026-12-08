import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StudioError } from '@studio/shared';
import { ffColor, probe, runFfmpeg, stageFont } from './ffmpeg.js';

/**
 * Media building blocks used by the video nodes. All functions take a working
 * directory (cwd for FFmpeg) and file names relative to it.
 */

export interface Frame {
  width: number;
  height: number;
  fps: number;
}

const PALETTE: [string, string][] = [
  ['#1F2937', '#FF6D5A'],
  ['#0F172A', '#3B82F6'],
  ['#1C1917', '#F59E0B'],
  ['#052E16', '#22C55E'],
  ['#2E1065', '#A855F7'],
  ['#172554', '#06B6D4'],
];

/** Wrap text to lines of at most `max` characters (for drawtext textfile). */
export function wrapText(text: string, max: number, maxLines = 4): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > max && line) {
      lines.push(line);
      line = w;
    } else line = (line + ' ' + w).trim();
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = `${kept[maxLines - 1]!.replace(/[.,;:!?]?$/, '')}…`;
    return kept.join('\n');
  }
  return lines.join('\n');
}

async function textFile(workDir: string, name: string, text: string): Promise<string> {
  // drawtext interprets % sequences in text files; escape them.
  await writeFile(path.join(workDir, name), text.replace(/%/g, '%%').replace(/\\/g, '\\\\'), 'utf8');
  return name;
}

/** Offline demo visual: animated gradient with scene caption. Clearly labelled DEMO. */
export async function createDemoClip(
  workDir: string,
  out: string,
  opts: Frame & { duration: number; index: number; label: string; signal?: AbortSignal },
): Promise<void> {
  const font = await stageFont(workDir);
  const [c0, c1] = PALETTE[opts.index % PALETTE.length]!;
  const label = await textFile(workDir, `${out}.label.txt`, wrapText(opts.label, Math.round(opts.width / 34), 4));
  const badge = await textFile(workDir, `${out}.badge.txt`, 'DEMO VISUAL');
  const fs = Math.round(Math.min(opts.width, opts.height) / 18);
  const vf = [
    `drawtext=fontfile=${font}:textfile=${label}:fontcolor=white:fontsize=${fs}:line_spacing=${Math.round(fs / 3)}:x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=black@0.35:boxborderw=${Math.round(fs / 2)}`,
    `drawtext=fontfile=${font}:textfile=${badge}:fontcolor=white@0.8:fontsize=${Math.round(fs / 2)}:x=${Math.round(fs / 2)}:y=${Math.round(fs / 2)}`,
  ].join(',');
  await runFfmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      `gradients=s=${opts.width}x${opts.height}:c0=${ffColor(c0)}:c1=${ffColor(c1)}:x0=0:y0=0:x1=${opts.width}:y1=${opts.height}:speed=0.015:r=${opts.fps}:d=${opts.duration.toFixed(3)}`,
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '24',
      '-pix_fmt',
      'yuv420p',
      out,
    ],
    { cwd: workDir, ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs: 5 * 60_000 },
  );
}

/**
 * Normalise any clip or still image to the target frame, exact duration and
 * fps, with optional fade transitions. Short clips are looped.
 */
export async function normalizeClip(
  workDir: string,
  input: string,
  out: string,
  opts: Frame & { duration: number; isImage: boolean; fadeIn: boolean; fadeOut: boolean; signal?: AbortSignal },
): Promise<void> {
  const d = opts.duration;
  const scale = `scale=${opts.width}:${opts.height}:force_original_aspect_ratio=increase,crop=${opts.width}:${opts.height},setsar=1`;
  const filters: string[] = [];
  if (opts.isImage) {
    // Gentle Ken Burns zoom on stills.
    const frames = Math.ceil(d * opts.fps);
    filters.push(
      `scale=${opts.width * 2}:${opts.height * 2}:force_original_aspect_ratio=increase,crop=${opts.width * 2}:${opts.height * 2}`,
      `zoompan=z='min(zoom+0.0008,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${opts.width}x${opts.height}:fps=${opts.fps}`,
    );
  } else {
    filters.push(scale, `fps=${opts.fps}`);
  }
  if (opts.fadeIn) filters.push('fade=t=in:st=0:d=0.35');
  if (opts.fadeOut) filters.push(`fade=t=out:st=${Math.max(0, d - 0.35).toFixed(3)}:d=0.35`);
  filters.push('format=yuv420p');
  const inputArgs = opts.isImage ? ['-loop', '1', '-i', input] : ['-stream_loop', '-1', '-i', input];
  await runFfmpeg(
    [
      ...inputArgs,
      '-t',
      d.toFixed(3),
      '-an',
      '-vf',
      filters.join(','),
      '-r',
      String(opts.fps),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      out,
    ],
    { cwd: workDir, ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs: 10 * 60_000 },
  );
}

/** Title card (intro/outro) with brand accent. */
export async function createCard(
  workDir: string,
  out: string,
  opts: Frame & { duration: number; text: string; accent: string; signal?: AbortSignal },
): Promise<void> {
  const font = await stageFont(workDir);
  const tf = await textFile(workDir, `${out}.txt`, wrapText(opts.text, Math.round(opts.width / 40), 4));
  const fs = Math.round(Math.min(opts.width, opts.height) / 16);
  const bar = Math.round(opts.height / 90);
  await runFfmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      `color=c=0x141414:s=${opts.width}x${opts.height}:r=${opts.fps}:d=${opts.duration.toFixed(3)}`,
      '-vf',
      [
        `drawbox=x=0:y=ih-${bar}:w=iw:h=${bar}:color=${ffColor(opts.accent)}:t=fill`,
        `drawtext=fontfile=${font}:textfile=${tf}:fontcolor=white:fontsize=${fs}:line_spacing=${Math.round(fs / 3)}:x=(w-text_w)/2:y=(h-text_h)/2`,
        'fade=t=in:st=0:d=0.4',
        `fade=t=out:st=${Math.max(0, opts.duration - 0.4).toFixed(3)}:d=0.4`,
        'format=yuv420p',
      ].join(','),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      out,
    ],
    { cwd: workDir, ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs: 2 * 60_000 },
  );
}

/** Silent placeholder narration (demo). */
export async function createSilence(workDir: string, out: string, duration: number): Promise<void> {
  await runFfmpeg(['-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo`, '-t', duration.toFixed(3), '-c:a', 'pcm_s16le', out], {
    cwd: workDir,
    timeoutMs: 60_000,
  });
}

/**
 * Locally synthesised ambient pad (A-major chord with slow tremolo). Generated
 * from math, so it carries no third-party copyright.
 */
export async function createAmbientMusic(workDir: string, out: string, duration: number): Promise<void> {
  const expr =
    '0.10*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.08*t))+0.07*sin(2*PI*277.18*t)*(0.6+0.4*sin(2*PI*0.06*t+1))+0.06*sin(2*PI*329.63*t)*(0.6+0.4*sin(2*PI*0.05*t+2))+0.04*sin(2*PI*110*t)';
  await runFfmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      `aevalsrc='${expr}|${expr}':s=48000:d=${duration.toFixed(3)}`,
      '-af',
      'lowpass=f=1800,volume=0.8',
      '-c:a',
      'pcm_s16le',
      out,
    ],
    { cwd: workDir, timeoutMs: 2 * 60_000 },
  );
}

/** Concatenate same-encoded clips with the concat demuxer. */
export async function concatClips(workDir: string, clips: string[], out: string, signal?: AbortSignal): Promise<void> {
  const list = clips.map((c) => `file '${c.replace(/'/g, "'\\''")}'`).join('\n');
  await writeFile(path.join(workDir, 'concat.txt'), list, 'utf8');
  await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', 'concat.txt', '-c', 'copy', out], {
    cwd: workDir,
    ...(signal ? { signal } : {}),
    timeoutMs: 10 * 60_000,
  });
}

/**
 * Build the narration track: each scene's audio padded/trimmed to the scene
 * duration, with leading/trailing silence for intro/outro cards.
 */
export async function buildNarrationTrack(
  workDir: string,
  segments: { file: string | null; duration: number }[],
  out: string,
  signal?: AbortSignal,
): Promise<void> {
  const args: string[] = [];
  const filters: string[] = [];
  let idx = 0;
  const labels: string[] = [];
  segments.forEach((seg, i) => {
    if (seg.file) {
      args.push('-i', seg.file);
      filters.push(
        `[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=0:${seg.duration.toFixed(3)},asetpts=N/SR/TB[s${i}]`,
      );
      idx++;
    } else {
      filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${seg.duration.toFixed(3)},asetpts=N/SR/TB[s${i}]`);
    }
    labels.push(`[s${i}]`);
  });
  filters.push(`${labels.join('')}concat=n=${segments.length}:v=0:a=1[out]`);
  await runFfmpeg([...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-c:a', 'pcm_s16le', out], {
    cwd: workDir,
    ...(signal ? { signal } : {}),
    timeoutMs: 10 * 60_000,
  });
}

export interface FinalRenderOptions extends Frame {
  video: string;
  narration: string;
  music: { file: string; volume: number; fadeIn: number; fadeOut: number; loop: boolean; ducking: boolean } | null;
  subtitles: { file: string; style: string } | null;
  watermark: string | null;
  logo: string | null;
  duration: number;
  crf: number;
  preset: string;
  out: string;
  signal?: AbortSignal;
  onProgress?: (f: number) => void;
}

export async function renderFinal(workDir: string, o: FinalRenderOptions): Promise<void> {
  const args: string[] = ['-i', o.video, '-i', o.narration];
  let inputIdx = 2;
  const fc: string[] = [];

  // ---- video chain
  let v = '[0:v]';
  const vf: string[] = [];
  if (o.subtitles) vf.push(`subtitles=${o.subtitles.file}:force_style='${o.subtitles.style}'`);
  if (o.watermark) {
    const font = await stageFont(workDir);
    const wm = await textFile(workDir, 'watermark.txt', o.watermark);
    const fs = Math.round(Math.min(o.width, o.height) / 40);
    vf.push(`drawtext=fontfile=${font}:textfile=${wm}:fontcolor=white@0.55:fontsize=${fs}:x=w-text_w-${fs}:y=${fs}`);
  }
  if (vf.length) {
    fc.push(`${v}${vf.join(',')}[vbase]`);
    v = '[vbase]';
  }
  if (o.logo) {
    args.push('-i', o.logo);
    const logoW = Math.round(o.width / 10);
    fc.push(`[${inputIdx}:v]scale=${logoW}:-1,format=rgba,colorchannelmixer=aa=0.85[logo]`);
    fc.push(`${v}[logo]overlay=x=W-w-${Math.round(logoW / 4)}:y=H-h-${Math.round(logoW / 4)}[vlogo]`);
    v = '[vlogo]';
    inputIdx++;
  }
  fc.push(`${v}format=yuv420p[vout]`);

  // ---- audio chain
  fc.push(`[1:a]aformat=sample_rates=48000:channel_layouts=stereo[nar]`);
  if (o.music) {
    args.push(...(o.music.loop ? ['-stream_loop', '-1'] : []), '-i', o.music.file);
    const mIdx = inputIdx;
    inputIdx++;
    const fadeOutStart = Math.max(0, o.duration - o.music.fadeOut);
    fc.push(
      `[${mIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${o.duration.toFixed(3)},asetpts=N/SR/TB,volume=${o.music.volume},afade=t=in:st=0:d=${o.music.fadeIn},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${o.music.fadeOut}[mus]`,
    );
    if (o.music.ducking) {
      fc.push(`[nar]asplit=2[nar1][narsc]`);
      fc.push(`[mus][narsc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[musd]`);
      fc.push(`[nar1][musd]amix=inputs=2:duration=first:normalize=0[aout]`);
    } else {
      fc.push(`[nar][mus]amix=inputs=2:duration=first:normalize=0[aout]`);
    }
  } else {
    fc.push(`[nar]anull[aout]`);
  }

  await runFfmpeg(
    [
      ...args,
      '-filter_complex',
      fc.join(';'),
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-t',
      o.duration.toFixed(3),
      '-r',
      String(o.fps),
      '-c:v',
      'libx264',
      '-preset',
      o.preset,
      '-crf',
      String(o.crf),
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '48000',
      '-movflags',
      '+faststart',
      o.out,
    ],
    {
      cwd: workDir,
      ...(o.signal ? { signal: o.signal } : {}),
      timeoutMs: 60 * 60_000,
      expectedDurationSeconds: o.duration,
      ...(o.onProgress ? { onProgress: o.onProgress } : {}),
    },
  );
}

/** Validate a rendered file with FFprobe and throw a descriptive error if anything is off. */
export async function validateRender(file: string, expect: { width: number; height: number; minDuration: number; requireAudio: boolean }) {
  const info = await probe(file);
  const problems: string[] = [];
  if (!info.video) problems.push('no video stream');
  else {
    if (info.video.codec !== 'h264') problems.push(`video codec is ${info.video.codec}, expected h264`);
    if (info.video.width !== expect.width || info.video.height !== expect.height) {
      problems.push(`resolution ${info.video.width}x${info.video.height}, expected ${expect.width}x${expect.height}`);
    }
  }
  if (expect.requireAudio && !info.audio) problems.push('no audio stream');
  if (info.audio && info.audio.codec !== 'aac') problems.push(`audio codec is ${info.audio.codec}, expected aac`);
  if (!(info.durationSeconds >= expect.minDuration)) problems.push(`duration ${info.durationSeconds.toFixed(2)}s is too short`);
  if (info.sizeBytes <= 0) problems.push('file is empty');
  if (problems.length) throw new StudioError('validation', `Rendered video failed validation: ${problems.join('; ')}`);
  return info;
}

/** 1280×720 JPEG thumbnail under 2 MB with optional title overlay. */
export async function createThumbnail(
  workDir: string,
  input: string,
  out: string,
  opts: { atSeconds: number; isImage: boolean; title: string | null; textColor: string; accent: string },
): Promise<void> {
  const W = 1280;
  const H = 720;
  const vf = [`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`];
  if (opts.title) {
    const font = await stageFont(workDir);
    const tf = await textFile(workDir, 'thumb-title.txt', wrapText(opts.title.toUpperCase(), 22, 3));
    vf.push(
      `drawbox=x=0:y=ih*0.52:w=iw:h=ih*0.48:color=black@0.55:t=fill`,
      `drawbox=x=48:y=ih*0.56:w=14:h=ih*0.36:color=${ffColor(opts.accent)}:t=fill`,
      `drawtext=fontfile=${font}:textfile=${tf}:fontcolor=${ffColor(opts.textColor)}:fontsize=64:line_spacing=10:x=88:y=h*0.56+((h*0.36-text_h)/2):borderw=3:bordercolor=black@0.6`,
    );
  }
  const inputArgs = opts.isImage ? ['-i', input] : ['-ss', opts.atSeconds.toFixed(2), '-i', input];
  for (const q of [3, 6, 10]) {
    await runFfmpeg([...inputArgs, '-frames:v', '1', '-vf', vf.join(','), '-q:v', String(q), out], { cwd: workDir, timeoutMs: 60_000 });
    const info = await probe(path.join(workDir, out));
    if (info.sizeBytes > 0 && info.sizeBytes <= 2 * 1024 * 1024) return;
  }
  throw new StudioError('validation', 'Could not produce a thumbnail under 2 MB');
}

export function qualityPreset(q: 'draft' | 'standard' | 'high'): { crf: number; preset: string } {
  return q === 'draft' ? { crf: 28, preset: 'veryfast' } : q === 'high' ? { crf: 18, preset: 'slow' } : { crf: 23, preset: 'medium' };
}

/** libass force_style string. Colours are &HAABBGGRR. */
export function assStyle(o: {
  font: string;
  fontSize: number;
  textColor: string;
  backgroundColor: string;
  backgroundOpacity: number;
  position: 'bottom' | 'middle' | 'top';
  height: number;
}): string {
  const bgr = (hex: string) => {
    const h = hex.replace('#', '');
    return `${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase();
  };
  const alpha = Math.round((1 - o.backgroundOpacity) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
  // libass scales from a PlayResY of 288 by default; convert the 1080p font size.
  const size = Math.round((o.fontSize * 288) / 1080);
  const alignment = o.position === 'top' ? 8 : o.position === 'middle' ? 5 : 2;
  // Keep captions inside the title-safe area (~8% margin).
  const marginV = o.position === 'middle' ? 0 : Math.round(288 * 0.08);
  const font = o.font.replace(/[^A-Za-z0-9 _-]/g, '') || 'Arial';
  return [
    `FontName=${font}`,
    `FontSize=${size}`,
    `PrimaryColour=&H00${bgr(o.textColor)}`,
    `BackColour=&H${alpha}${bgr(o.backgroundColor)}`,
    `OutlineColour=&H${alpha}${bgr(o.backgroundColor)}`,
    'BorderStyle=4',
    'Outline=1',
    'Shadow=0',
    `Alignment=${alignment}`,
    `MarginV=${marginV}`,
    'MarginL=24',
    'MarginR=24',
  ].join(',');
}
