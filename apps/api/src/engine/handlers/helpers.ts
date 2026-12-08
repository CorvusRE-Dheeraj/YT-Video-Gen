import path from 'node:path';
import type { MediaKind } from '@prisma/client';
import { RESOLUTIONS, type Scene, StudioError, type VideoContent, videoContentSchema } from '@studio/shared';
import { z } from 'zod';
import type { NodeContext } from '../types.js';

/** Storage key for an artefact produced by a node. */
export function assetKey(ctx: NodeContext, name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_');
  return `executions/${ctx.executionId}/${ctx.nodeId}/${safe}`;
}

export interface SavedAsset {
  id: string;
  key: string;
  sizeBytes: number;
}

/** Store a local file and register it as a MediaAsset owned by the execution. */
export async function saveAsset(
  ctx: NodeContext,
  localFile: string,
  opts: {
    name: string;
    kind: MediaKind;
    mimeType: string;
    source: 'generated' | 'stock' | 'demo' | 'uploaded';
    license?: string;
    attribution?: string;
    sourceUrl?: string;
    durationSeconds?: number;
    width?: number;
    height?: number;
    isDemo?: boolean;
  },
): Promise<SavedAsset> {
  const key = assetKey(ctx, opts.name);
  const info = await ctx.app.storage.putFile(key, localFile, opts.mimeType);
  const row = await ctx.app.prisma.mediaAsset.upsert({
    where: { storageKey: key },
    create: {
      executionId: ctx.executionId,
      kind: opts.kind,
      storageKey: key,
      mimeType: opts.mimeType,
      sizeBytes: info.size,
      source: opts.source,
      license: opts.license ?? null,
      attribution: opts.attribution ?? null,
      sourceUrl: opts.sourceUrl ?? null,
      durationSeconds: opts.durationSeconds ?? null,
      width: opts.width ?? null,
      height: opts.height ?? null,
      isDemo: opts.isDemo ?? ctx.isDemo,
    },
    update: { sizeBytes: info.size, durationSeconds: opts.durationSeconds ?? null },
  });
  return { id: row.id, key, sizeBytes: info.size };
}

/** Download a stored object into the node's work dir and return the relative file name. */
export async function fetchToWorkDir(ctx: NodeContext, key: string, name: string): Promise<string> {
  await ctx.app.storage.downloadToFile(key, path.join(ctx.workDir, name));
  return name;
}

export function requireContent(ctx: NodeContext): VideoContent {
  const parsed = videoContentSchema.safeParse(ctx.input.content);
  if (!parsed.success) throw new StudioError('validation', 'Upstream video content is missing or invalid (connect a Google Gemini node)');
  return parsed.data;
}

export function frameFor(aspect: VideoContent['aspectRatio']) {
  return RESOLUTIONS[aspect];
}

export const voiceoverSchema = z.object({
  provider: z.string(),
  isDemo: z.boolean(),
  scenes: z.array(z.object({ sceneId: z.number(), key: z.string().nullable(), durationSeconds: z.number() })),
});
export type VoiceoverOutput = z.infer<typeof voiceoverSchema>;

export const clipsSchema = z.array(
  z.object({
    sceneId: z.number(),
    part: z.number(),
    key: z.string(),
    kind: z.enum(['video', 'image']),
    durationSeconds: z.number(),
    source: z.string(),
    attribution: z.string().nullable(),
    license: z.string().nullable(),
    isDemo: z.boolean(),
  }),
);
export type ClipsOutput = z.infer<typeof clipsSchema>;

/**
 * Scene timeline shared by Subtitles and Rendering so captions and picture use
 * identical boundaries. With narration, scenes last as long as their measured
 * audio plus a short breath; without, the script's planned duration is used.
 */
export function sceneTimeline(
  content: VideoContent,
  voiceover?: VoiceoverOutput | null,
): { scene: Scene; start: number; duration: number }[] {
  let t = 0;
  return content.scenes.map((scene) => {
    const voice = voiceover?.scenes.find((v) => v.sceneId === scene.sceneId);
    const duration = voice ? Math.max(voice.durationSeconds + 0.35, 1.5) : Math.max(scene.durationSeconds, 1.5);
    const entry = { scene, start: t, duration: Math.round(duration * 1000) / 1000 };
    t += entry.duration;
    return entry;
  });
}

export function optionalVoiceover(ctx: NodeContext): VoiceoverOutput | null {
  if (ctx.input.voiceover === undefined) return null;
  const parsed = voiceoverSchema.safeParse(ctx.input.voiceover);
  return parsed.success ? parsed.data : null;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason instanceof Error ? signal.reason : new StudioError('cancelled', 'Cancelled'));
      },
      { once: true },
    );
  });
}
