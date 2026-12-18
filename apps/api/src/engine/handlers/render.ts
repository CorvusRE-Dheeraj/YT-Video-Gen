import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StudioError } from '@studio/shared';
import { type Cue, toSrt, toVtt } from '@studio/workflow-engine';
import { z } from 'zod';
import { json } from '../../lib/prisma.js';
import {
  assStyle,
  buildNarrationTrack,
  concatClips,
  createAmbientMusic,
  createCard,
  createThumbnail,
  normalizeClip,
  qualityPreset,
  renderFinal,
  validateRender,
} from '../../media/pipeline.js';
import { success, type NodeHandler } from '../types.js';
import {
  clipsSchema,
  fetchToWorkDir,
  frameFor,
  optionalVoiceover,
  requireContent,
  saveAsset,
  sceneTimeline,
  withMediaCredits,
} from './helpers.js';

interface RenderCfg {
  quality: 'draft' | 'standard' | 'high';
  fps: number;
  introText: string;
  outroText: string;
  watermarkText: string;
  logoAssetId: string | null;
  requireAudio: boolean;
}

const subtitlesSchema = z
  .object({
    cues: z.array(z.object({ index: z.number(), start: z.number(), end: z.number(), text: z.string() })),
    mode: z.enum(['burn', 'file', 'both']),
    style: z.object({
      font: z.string(),
      fontSize: z.number(),
      textColor: z.string(),
      backgroundColor: z.string(),
      backgroundOpacity: z.number(),
      position: z.enum(['bottom', 'middle', 'top']),
    }),
  })
  .nullable()
  .optional();

const musicSchema = z
  .object({
    kind: z.enum(['generated', 'uploaded']),
    key: z.string().optional(),
    license: z.string().optional(),
    attribution: z.string().nullable().optional(),
    volume: z.number(),
    fadeIn: z.number(),
    fadeOut: z.number(),
    loop: z.boolean(),
    ducking: z.boolean(),
  })
  .nullable()
  .optional();

const INTRO_SECONDS = 2.5;
const OUTRO_SECONDS = 3;

const unresolved = (s: string) => !s.trim() || /\{\{.*\}\}/.test(s);

export const renderHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as RenderCfg;
  const content = requireContent(ctx);
  const clipsParsed = clipsSchema.safeParse(ctx.input.clips);
  if (!clipsParsed.success || clipsParsed.data.length === 0)
    throw new StudioError('validation', 'No clips to render (connect a Video Generation node)');
  const clips = clipsParsed.data;
  const voice = optionalVoiceover(ctx);
  const subs = subtitlesSchema.safeParse(ctx.input.subtitles).data ?? null;
  const music = musicSchema.safeParse(ctx.input.music).data ?? null;
  const { width, height } = frameFor(content.aspectRatio);
  const frame = { width, height, fps: cfg.fps };
  const timeline = sceneTimeline(content, voice);
  const { prisma } = ctx.app;
  const isDemo = ctx.isDemo || clips.some((c) => c.isDemo) || Boolean(voice?.isDemo);

  // Register the video early so failures are visible in the library.
  const video = await prisma.generatedVideo.upsert({
    where: { executionId: ctx.executionId },
    create: {
      executionId: ctx.executionId,
      workflowId: ctx.workflowId,
      title: content.title,
      description: withMediaCredits(content.description, ctx.input.visuals),
      script: content.script,
      tags: json(content.tags),
      videoPath: '',
      duration: 0,
      resolution: `${width}x${height}`,
      aspectRatio: content.aspectRatio,
      fileSize: 0,
      status: 'GENERATING',
      isDemo,
    },
    update: { status: 'GENERATING' },
  });

  const steps = timeline.length + 4;
  let step = 0;
  const tick = (msg: string) => ctx.progress(Math.min(0.6, (++step / steps) * 0.6), msg);

  // 1. Normalise every scene (all parts) to the timeline duration.
  const segments: string[] = [];
  const intro = unresolved(cfg.introText) ? null : cfg.introText;
  const outro = unresolved(cfg.outroText) ? null : cfg.outroText;
  if (intro) {
    await createCard(ctx.workDir, 'intro.mp4', { ...frame, duration: INTRO_SECONDS, text: intro, accent: '#FF6D5A', signal: ctx.signal });
    segments.push('intro.mp4');
  }
  for (const t of timeline) {
    ctx.throwIfCancelled();
    const parts = clips.filter((c) => c.sceneId === t.scene.sceneId).sort((a, b) => a.part - b.part);
    if (!parts.length) throw new StudioError('validation', `No clip for scene ${t.scene.sceneId}`);
    const fade = t.scene.transition === 'fade' || t.scene.transition === 'dissolve';
    for (const [pi, part] of parts.entries()) {
      const src = await fetchToWorkDir(ctx, part.key, `src-${t.scene.sceneId}-${pi}${path.extname(part.key) || '.mp4'}`);
      const out = `norm-${t.scene.sceneId}-${pi}.mp4`;
      await normalizeClip(ctx.workDir, src, out, {
        ...frame,
        duration: t.duration / parts.length,
        isImage: part.kind === 'image',
        fadeIn: fade && pi === 0,
        fadeOut: fade && pi === parts.length - 1,
        signal: ctx.signal,
      });
      segments.push(out);
    }
    await tick(`Prepared scene ${t.scene.sceneId}`);
  }
  if (outro) {
    await createCard(ctx.workDir, 'outro.mp4', { ...frame, duration: OUTRO_SECONDS, text: outro, accent: '#FF6D5A', signal: ctx.signal });
    segments.push('outro.mp4');
  }
  await concatClips(ctx.workDir, segments, 'visual.mp4', ctx.signal);
  await tick('Joined scenes');

  // 2. Narration track aligned to the same timeline.
  const introLen = intro ? INTRO_SECONDS : 0;
  const total = introLen + timeline.reduce((n, t) => n + t.duration, 0) + (outro ? OUTRO_SECONDS : 0);
  const narrationSegments: { file: string | null; duration: number }[] = [];
  if (intro) narrationSegments.push({ file: null, duration: INTRO_SECONDS });
  for (const t of timeline) {
    const v = voice?.scenes.find((s) => s.sceneId === t.scene.sceneId);
    const file = v?.key ? await fetchToWorkDir(ctx, v.key, `voice-${t.scene.sceneId}${path.extname(v.key)}`) : null;
    narrationSegments.push({ file, duration: t.duration });
  }
  if (outro) narrationSegments.push({ file: null, duration: OUTRO_SECONDS });
  await buildNarrationTrack(ctx.workDir, narrationSegments, 'narration.wav', ctx.signal);
  await tick('Built narration track');

  // 3. Music bed.
  let musicFile: string | null = null;
  if (music?.kind === 'generated') {
    await createAmbientMusic(ctx.workDir, 'music.wav', total);
    musicFile = 'music.wav';
  } else if (music?.kind === 'uploaded' && music.key) {
    musicFile = await fetchToWorkDir(ctx, music.key, `music${path.extname(music.key) || '.mp3'}`);
  }

  // 4. Subtitles shifted by the intro length.
  const shifted: Cue[] | null = subs ? subs.cues.map((c) => ({ ...c, start: c.start + introLen, end: c.end + introLen })) : null;
  if (shifted) {
    await writeFile(path.join(ctx.workDir, 'subs.srt'), toSrt(shifted), 'utf8');
    await writeFile(path.join(ctx.workDir, 'subs.vtt'), toVtt(shifted), 'utf8');
  }
  const burn = Boolean(subs && shifted && (subs.mode === 'burn' || subs.mode === 'both'));

  // 5. Logo.
  let logoFile: string | null = null;
  if (cfg.logoAssetId) {
    const logo = await prisma.mediaAsset.findFirst({ where: { id: cfg.logoAssetId, ownerId: ctx.ownerId, kind: 'IMAGE' } });
    if (!logo) throw new StudioError('validation', 'Selected logo image no longer exists');
    logoFile = await fetchToWorkDir(ctx, logo.storageKey, `logo${path.extname(logo.storageKey) || '.png'}`);
  }

  // 6. Final encode.
  const q = qualityPreset(cfg.quality);
  await renderFinal(ctx.workDir, {
    ...frame,
    video: 'visual.mp4',
    narration: 'narration.wav',
    music:
      musicFile && music
        ? {
            file: musicFile,
            volume: music.volume,
            fadeIn: music.fadeIn,
            fadeOut: music.fadeOut,
            loop: music.loop,
            ducking: music.ducking && Boolean(voice && !voice.isDemo),
          }
        : null,
    subtitles: burn && subs ? { file: 'subs.srt', style: assStyle({ ...subs.style, height }) } : null,
    watermark: unresolved(cfg.watermarkText) ? null : cfg.watermarkText,
    logo: logoFile,
    duration: total,
    crf: q.crf,
    preset: q.preset,
    out: 'final.mp4',
    signal: ctx.signal,
    onProgress: (f) => void ctx.progress(0.6 + f * 0.35, 'Encoding'),
  });

  // 7. Validate with FFprobe before anything is published.
  const info = await validateRender(path.join(ctx.workDir, 'final.mp4'), {
    width,
    height,
    minDuration: Math.max(1, total * 0.9),
    requireAudio: cfg.requireAudio,
  });

  const final = await saveAsset(ctx, path.join(ctx.workDir, 'final.mp4'), {
    name: 'final.mp4',
    kind: 'VIDEO',
    mimeType: 'video/mp4',
    source: isDemo ? 'demo' : 'generated',
    durationSeconds: info.durationSeconds,
    width,
    height,
    isDemo,
  });
  let srtKey: string | null = null;
  let vttKey: string | null = null;
  if (shifted) {
    srtKey = (
      await saveAsset(ctx, path.join(ctx.workDir, 'subs.srt'), {
        name: 'captions.srt',
        kind: 'SUBTITLE',
        mimeType: 'application/x-subrip',
        source: 'generated',
        isDemo,
      })
    ).key;
    vttKey = (
      await saveAsset(ctx, path.join(ctx.workDir, 'subs.vtt'), {
        name: 'captions.vtt',
        kind: 'SUBTITLE',
        mimeType: 'text/vtt',
        source: 'generated',
        isDemo,
      })
    ).key;
  }

  const exec = await prisma.execution.findUnique({ where: { id: ctx.executionId }, select: { estimatedCost: true } });
  const sources = {
    visuals: clips.map((c) => ({
      sceneId: c.sceneId,
      source: c.source,
      attribution: c.attribution,
      license: c.license,
      ...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
      isDemo: c.isDemo,
    })),
    voice: voice ? { provider: voice.provider, isDemo: voice.isDemo } : null,
    music: music ? { kind: music.kind, license: music.license ?? null, attribution: music.attribution ?? null } : null,
    captions: subs ? { burned: burn, timing: 'estimated within scenes' } : null,
  };
  await prisma.generatedVideo.update({
    where: { id: video.id },
    data: {
      videoPath: final.key,
      subtitlePath: srtKey,
      vttPath: vttKey,
      duration: info.durationSeconds,
      fileSize: final.sizeBytes,
      status: 'RENDERED',
      isDemo,
      metadata: json(sources),
      estimatedCost: exec?.estimatedCost ?? 0,
    },
  });
  await ctx.log(
    'info',
    `Rendered ${width}x${height} ${info.durationSeconds.toFixed(1)}s MP4 (${(final.sizeBytes / 1_048_576).toFixed(1)} MB), validated with FFprobe`,
  );
  return success({
    video: {
      generatedVideoId: video.id,
      key: final.key,
      durationSeconds: info.durationSeconds,
      width,
      height,
      sizeBytes: final.sizeBytes,
      subtitleKey: srtKey,
      vttKey,
      isDemo,
    },
  });
};

interface ThumbCfg {
  source: 'frame' | 'uploaded';
  frameAtSeconds: number;
  mediaAssetId: string | null;
  overlayTitle: boolean;
  titleText: string;
  textColor: string;
  accentColor: string;
}

const videoRefSchema = z.object({ generatedVideoId: z.string(), key: z.string(), durationSeconds: z.number() });

export const thumbnailHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as ThumbCfg;
  const video = videoRefSchema.safeParse(ctx.input.video);
  if (!video.success) throw new StudioError('validation', 'Thumbnail needs a rendered video from an upstream Video Rendering node');
  let input: string;
  let isImage = false;
  if (cfg.source === 'uploaded') {
    if (!cfg.mediaAssetId) throw new StudioError('validation', 'Select an uploaded image');
    const img = await ctx.app.prisma.mediaAsset.findFirst({ where: { id: cfg.mediaAssetId, ownerId: ctx.ownerId, kind: 'IMAGE' } });
    if (!img) throw new StudioError('validation', 'Selected image no longer exists');
    input = await fetchToWorkDir(ctx, img.storageKey, `source${path.extname(img.storageKey) || '.png'}`);
    isImage = true;
  } else {
    input = await fetchToWorkDir(ctx, video.data.key, 'video.mp4');
  }
  const at = Math.min(cfg.frameAtSeconds, Math.max(0, video.data.durationSeconds - 0.5));
  const title = cfg.overlayTitle && !unresolved(cfg.titleText) ? cfg.titleText.replace(/^\[DEMO\]\s*/, '') : null;
  await createThumbnail(ctx.workDir, input, 'thumbnail.jpg', {
    atSeconds: at,
    isImage,
    title,
    textColor: cfg.textColor,
    accent: cfg.accentColor,
  });
  const saved = await saveAsset(ctx, path.join(ctx.workDir, 'thumbnail.jpg'), {
    name: 'thumbnail.jpg',
    kind: 'THUMBNAIL',
    mimeType: 'image/jpeg',
    source: 'generated',
    width: 1280,
    height: 720,
  });
  await ctx.app.prisma.generatedVideo.update({ where: { id: video.data.generatedVideoId }, data: { thumbnailPath: saved.key } });
  await ctx.log('info', `Thumbnail 1280x720 JPEG (${Math.round(saved.sizeBytes / 1024)} KB)`);
  return success({ thumbnail: { key: saved.key, width: 1280, height: 720, sizeBytes: saved.sizeBytes, mimeType: 'image/jpeg' } });
};
