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
    source: 'generated' | 'stock' | 'demo' | 'uploaded' | 'library';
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
    /** Source page of stock media (shown to users as attribution). */
    sourceUrl: z.string().nullable().optional(),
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

const DESCRIPTION_MAX_BYTES = 5000;
/** Generic, because fallback media (e.g. the user's library) can appear next to Commons files; each line names its source. */
export const MEDIA_CREDITS_HEADER = 'Media credits:';

/**
 * Append licence credits (e.g. CC BY attribution) to a YouTube description. The credits
 * are never cut: when the description would exceed YouTube's 5000-byte limit, the
 * description text is shortened instead. Credit lines already present are not repeated.
 * Throws when the credits alone do not fit, because publishing without required
 * attribution is not allowed.
 */
export function appendMediaCredits(description: string, creditLines: string[]): string {
  const clean = (s: string) => s.replace(/[<>]/g, '').trim();
  const base = clean(description);
  const lines = [...new Set(creditLines.map(clean).filter(Boolean))].filter((l) => !base.includes(l));
  if (!lines.length) return base;
  const block = `${MEDIA_CREDITS_HEADER}\n${lines.map((l) => `• ${l}`).join('\n')}`;
  const blockBytes = Buffer.byteLength(block, 'utf8');
  if (blockBytes > DESCRIPTION_MAX_BYTES - 10) {
    throw new StudioError(
      'validation',
      `The required media credits (${blockBytes} bytes) do not fit in YouTube's 5000-byte description limit. Use fewer scenes so fewer credited files are needed.`,
    );
  }
  const room = DESCRIPTION_MAX_BYTES - blockBytes - 2;
  let head = base;
  if (Buffer.byteLength(head, 'utf8') > room) {
    while (head && Buffer.byteLength(`${head}…`, 'utf8') > room) head = head.slice(0, -20);
    head = `${head.trimEnd()}…`;
  }
  return head ? `${head}\n\n${block}` : block;
}

/** Description with the credit lines produced by a stock provider (visuals.descriptionCredits), if any. */
export function withMediaCredits(description: string, visuals: unknown): string {
  const lines = z.array(z.string()).safeParse((visuals as { descriptionCredits?: unknown } | null | undefined)?.descriptionCredits);
  if (!lines.success || !lines.data.length) return description;
  try {
    return appendMediaCredits(description, lines.data);
  } catch {
    return description; // the YouTube node enforces the limit with a clear error
  }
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
