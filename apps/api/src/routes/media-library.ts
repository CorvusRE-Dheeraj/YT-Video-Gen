import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { LIBRARY_VIDEO_MAX_BYTES, normalizeTags } from '@studio/provider-adapters';
import { StudioError } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { readOrWrite } from '../http/auth.js';
import { streamObject } from '../http/media.js';
import { param, parse, user } from '../http/util.js';
import { audit } from '../services/audit.js';
import {
  LIBRARY_SOURCE,
  ingestLibraryFile,
  libraryMetadataSchema,
  librarySummary,
  libraryUpdateSchema,
  listLibraryAssets,
} from '../services/media-library.js';

const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().trim().max(60).optional(),
  kind: z.enum(['video', 'image']).optional(),
});

/**
 * Local Stock Media Library: licensed MP4 videos and photos uploaded by the
 * user, matched to scene descriptions by the Video Generation node
 * (provider "local_library"). Strictly owner-scoped; files are streamed only to
 * signed-in users and never exposed at a public URL.
 */
export function mediaLibraryRouter(app: AppContext): Router {
  const r = Router();
  r.use(readOrWrite);

  // Large videos go to disk, not memory. The temp file is removed after ingestion.
  const tmpDir = path.join(app.workDir, 'library-uploads');
  mkdirSync(tmpDir, { recursive: true });
  const upload = multer({
    storage: multer.diskStorage({
      destination: tmpDir,
      filename: (_req, _file, cb) => cb(null, `${randomUUID()}.upload`),
    }),
    limits: { fileSize: LIBRARY_VIDEO_MAX_BYTES, files: 1, fields: 12, fieldSize: 4000 },
  });

  r.get('/', async (req, res) => {
    const q = parse(listQuery, req.query);
    const owner = user(req).id;
    const [all, summary] = await Promise.all([listLibraryAssets(app, owner), librarySummary(app, owner)]);
    const needle = q.q?.toLowerCase();
    const items = all.filter(
      (a) =>
        (!q.kind || (q.kind === 'image') === (a.kind === 'IMAGE')) &&
        (!q.category || (a.category ?? '') === q.category.toLowerCase()) &&
        (!needle || [a.title, a.description, a.category, a.originalName, ...a.tags].some((v) => (v ?? '').toLowerCase().includes(needle))),
    );
    res.json({ items, summary, total: all.length });
  });

  r.get('/summary', async (req, res) => {
    res.json(await librarySummary(app, user(req).id));
  });

  r.post('/', upload.single('file'), async (req, res) => {
    if (!req.file) throw new StudioError('validation', 'No file uploaded (field name "file")');
    const tmp = req.file.path;
    try {
      const meta = parse(libraryMetadataSchema, req.body ?? {});
      const u = user(req);
      const asset = await ingestLibraryFile(app, u.id, { path: tmp, size: req.file.size, originalName: req.file.originalname }, meta);
      await audit(app, {
        userId: u.id,
        action: 'media_library.upload',
        resourceType: 'media',
        resourceId: asset.id,
        metadata: { kind: asset.kind, size: asset.sizeBytes, width: asset.width, height: asset.height },
      });
      res.status(201).json(asset);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  });

  r.patch('/:id', async (req, res) => {
    const u = user(req);
    const asset = await app.prisma.mediaAsset.findFirst({ where: { id: param(req, 'id'), ownerId: u.id, source: LIBRARY_SOURCE } });
    if (!asset) throw new StudioError('not_found', 'Library item not found');
    const body = parse(libraryUpdateSchema, req.body ?? {});
    const opt = (v: string | undefined) => (v === undefined ? undefined : v.trim() || null);
    const updated = await app.prisma.mediaAsset.update({
      where: { id: asset.id },
      data: {
        ...(body.title !== undefined ? { title: opt(body.title) } : {}),
        ...(body.description !== undefined ? { description: opt(body.description) } : {}),
        ...(body.category !== undefined ? { category: opt(body.category)?.toLowerCase() ?? null } : {}),
        ...(body.tags !== undefined ? { tags: normalizeTags(body.tags) } : {}),
        ...(body.license !== undefined ? { license: body.license.trim() } : {}),
        ...(body.attribution !== undefined ? { attribution: opt(body.attribution) } : {}),
        ...(body.sourceUrl !== undefined ? { sourceUrl: opt(body.sourceUrl) } : {}),
      },
    });
    await audit(app, { userId: u.id, action: 'media_library.update', resourceType: 'media', resourceId: asset.id });
    res.json(updated);
  });

  r.get('/:id/file', async (req, res) => {
    const asset = await app.prisma.mediaAsset.findFirst({ where: { id: param(req, 'id'), ownerId: user(req).id, source: LIBRARY_SOURCE } });
    if (!asset) throw new StudioError('not_found', 'Library item not found');
    await streamObject(app, req, res, asset.storageKey, { contentType: asset.mimeType });
  });

  /** Removing an item does not affect videos already rendered: each run keeps its own copy of the clips it used. */
  r.delete('/:id', async (req, res) => {
    const u = user(req);
    const asset = await app.prisma.mediaAsset.findFirst({ where: { id: param(req, 'id'), ownerId: u.id, source: LIBRARY_SOURCE } });
    if (!asset) throw new StudioError('not_found', 'Library item not found');
    await app.prisma.mediaAsset.delete({ where: { id: asset.id } });
    await app.storage.delete(asset.storageKey).catch(() => undefined);
    await audit(app, { userId: u.id, action: 'media_library.delete', resourceType: 'media', resourceId: asset.id });
    res.status(204).end();
  });

  return r;
}
