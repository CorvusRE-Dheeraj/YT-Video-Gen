import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { MediaAsset } from '@prisma/client';
import {
  LIBRARY_IMAGE_MAX_BYTES,
  LIBRARY_MAX_VIDEO_SECONDS,
  LIBRARY_MIN_SHORT_SIDE,
  LIBRARY_MIN_VIDEO_SECONDS,
  LIBRARY_VIDEO_MAX_BYTES,
  type LibraryItem,
  libraryOrientationOf,
  normalizeTags,
  wikimediaUserAgent,
} from '@studio/provider-adapters';
import { StudioError } from '@studio/shared';
import type { MediaLibrarySummary, ValidateOptions } from '@studio/workflow-engine';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { probe } from '../media/ffmpeg.js';
import { getMode } from './system-config.js';

/** `MediaAsset.source` of items in the Local Stock Media Library (kept apart from music/logo uploads). */
export const LIBRARY_SOURCE = 'library';

export const libraryMetadataSchema = z.object({
  title: z.string().trim().max(120).optional(),
  description: z.string().trim().max(1000).optional(),
  category: z.string().trim().max(60).optional(),
  /** Comma-separated (multipart form) or an array (JSON). */
  tags: z.union([z.string().max(2000), z.array(z.string().max(60)).max(100)]).optional(),
  license: z
    .string()
    .trim()
    .min(2, 'Describe the licence or rights for this file (e.g. "Purchased from … licence #123", "Own footage")')
    .max(300),
  attribution: z.string().trim().max(300).optional(),
  sourceUrl: z.string().trim().url().max(500).optional().or(z.literal('')),
});
export type LibraryMetadata = z.infer<typeof libraryMetadataSchema>;

export const libraryUpdateSchema = libraryMetadataSchema.partial().strict();

/** Identify a library upload by its magic bytes (never by extension or client MIME type). */
export function sniffLibraryFile(head: Buffer): { mime: string; kind: 'video' | 'image'; ext: string } | null {
  const hex = head.subarray(0, 12).toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return { mime: 'image/png', kind: 'image', ext: 'png' };
  if (hex.startsWith('ffd8ff')) return { mime: 'image/jpeg', kind: 'image', ext: 'jpg' };
  if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP')
    return { mime: 'image/webp', kind: 'image', ext: 'webp' };
  if (head.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = head.subarray(8, 12).toString('ascii');
    // MP4 family (isom, iso2..iso6, mp41, mp42, avc1, M4V, dash, MSNV …); audio-only M4A/M4B and QuickTime are rejected.
    if (/^(M4A|M4B|M4P|qt)/.test(brand)) return null;
    return { mime: 'video/mp4', kind: 'video', ext: 'mp4' };
  }
  return null;
}

async function readHead(file: string): Promise<Buffer> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function cleanOptional(v: string | undefined): string | null {
  const t = v?.trim();
  return t ? t : null;
}

/** Validate and store one uploaded file in the owner's library. The temp file is left for the caller to delete. */
export async function ingestLibraryFile(
  app: AppContext,
  ownerId: string,
  file: { path: string; size: number; originalName: string },
  meta: LibraryMetadata,
): Promise<MediaAsset> {
  const sniffed = sniffLibraryFile(await readHead(file.path));
  if (!sniffed)
    throw new StudioError('validation', 'Unsupported file type. Upload MP4 videos (H.264/H.265/AV1 …) or PNG, JPEG or WebP images.');
  const max = sniffed.kind === 'video' ? LIBRARY_VIDEO_MAX_BYTES : LIBRARY_IMAGE_MAX_BYTES;
  if (file.size > max)
    throw new StudioError('validation', `File is too large (max ${Math.round(max / 1024 / 1024)} MB for ${sniffed.kind}s)`);

  let info;
  try {
    info = await probe(file.path);
  } catch {
    throw new StudioError('validation', 'The file could not be read by FFprobe. It may be damaged or use an unsupported codec.');
  }
  if (!info.video || !info.video.width || !info.video.height)
    throw new StudioError('validation', 'The file has no picture (video stream).');
  const shortSide = Math.min(info.video.width, info.video.height);
  if (shortSide < LIBRARY_MIN_SHORT_SIDE)
    throw new StudioError(
      'validation',
      `Resolution ${info.video.width}x${info.video.height} is too small (at least ${LIBRARY_MIN_SHORT_SIDE}px on the short side).`,
    );
  let durationSeconds: number | null = null;
  if (sniffed.kind === 'video') {
    durationSeconds = Math.round(info.durationSeconds * 1000) / 1000;
    if (!(durationSeconds >= LIBRARY_MIN_VIDEO_SECONDS))
      throw new StudioError('validation', 'The video is shorter than 1 second or its duration is unreadable.');
    if (durationSeconds > LIBRARY_MAX_VIDEO_SECONDS)
      throw new StudioError('validation', 'The video is longer than 30 minutes. Upload shorter clips.');
  }

  const digest = await sha256File(file.path);
  const storageKey = `library/${ownerId}/${digest.slice(0, 32)}.${sniffed.ext}`;
  const existing = await app.prisma.mediaAsset.findUnique({ where: { storageKey } });
  if (existing) throw new StudioError('conflict', `This file is already in the library${existing.title ? ` ("${existing.title}")` : ''}.`);

  await app.storage.putFile(storageKey, file.path, sniffed.mime);
  const originalName = file.originalName.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 200) || `upload.${sniffed.ext}`;
  try {
    return await app.prisma.mediaAsset.create({
      data: {
        ownerId,
        kind: sniffed.kind === 'video' ? 'CLIP' : 'IMAGE',
        storageKey,
        originalName,
        mimeType: sniffed.mime,
        sizeBytes: file.size,
        durationSeconds,
        width: info.video.width,
        height: info.video.height,
        source: LIBRARY_SOURCE,
        title: cleanOptional(meta.title) ?? originalName.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' '),
        description: cleanOptional(meta.description),
        category: cleanOptional(meta.category)?.toLowerCase() ?? null,
        tags: normalizeTags(meta.tags),
        license: meta.license.trim(),
        attribution: cleanOptional(meta.attribution),
        sourceUrl: cleanOptional(meta.sourceUrl),
      },
    });
  } catch (err) {
    await app.storage.delete(storageKey).catch(() => undefined);
    throw err;
  }
}

export function toLibraryItem(a: MediaAsset): LibraryItem {
  return {
    id: a.id,
    kind: a.kind === 'IMAGE' ? 'image' : 'video',
    width: a.width ?? 0,
    height: a.height ?? 0,
    durationSeconds: a.durationSeconds,
    title: a.title,
    description: a.description,
    category: a.category,
    tags: a.tags,
    originalName: a.originalName,
  };
}

export async function listLibraryAssets(app: AppContext, ownerId: string): Promise<MediaAsset[]> {
  return app.prisma.mediaAsset.findMany({ where: { ownerId, source: LIBRARY_SOURCE }, orderBy: { createdAt: 'desc' }, take: 5000 });
}

/** Item counts used by validation and shown in the UI. */
export async function librarySummary(app: AppContext, ownerId: string): Promise<MediaLibrarySummary> {
  const rows = await app.prisma.mediaAsset.findMany({
    where: { ownerId, source: LIBRARY_SOURCE },
    select: { kind: true, category: true, width: true, height: true },
  });
  const s: MediaLibrarySummary = { videos: 0, images: 0, landscape: 0, portrait: 0, square: 0, categories: {} };
  for (const r of rows) {
    const isImage = r.kind === 'IMAGE';
    if (isImage) s.images++;
    else s.videos++;
    s[libraryOrientationOf(r.width ?? 0, r.height ?? 0)]++;
    const cat = (r.category ?? '').trim().toLowerCase();
    if (cat) {
      const c = (s.categories[cat] ??= { videos: 0, images: 0 });
      if (isImage) c.images++;
      else c.videos++;
    }
  }
  return s;
}

/** Everything `validateWorkflow` needs about an owner's resources (credentials and media library). */
export async function validationOptions(app: AppContext, ownerId: string, demoMode?: boolean): Promise<ValidateOptions> {
  const [mode, creds, mediaLibrary] = await Promise.all([
    demoMode === undefined ? getMode(app) : Promise.resolve({ demoMode }),
    app.prisma.credential.findMany({ where: { ownerId }, select: { id: true, provider: true } }),
    librarySummary(app, ownerId),
  ]);
  return {
    demoMode: mode.demoMode,
    credentials: new Map(creds.map((c) => [c.id, c.provider])),
    mediaLibrary,
    wikimediaContactConfigured: wikimediaContactConfigured(app.env.WIKIMEDIA_CONTACT),
  };
}

/** True when WIKIMEDIA_CONTACT would produce a policy-compliant User-Agent. */
export function wikimediaContactConfigured(contact: string): boolean {
  try {
    wikimediaUserAgent(contact);
    return true;
  } catch {
    return false;
  }
}
