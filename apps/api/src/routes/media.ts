import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { StudioError } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { readOrWrite } from '../http/auth.js';
import { sniffMime, streamObject } from '../http/media.js';
import { param, parse, user } from '../http/util.js';
import { audit } from '../services/audit.js';

const MAX_BYTES = 50 * 1024 * 1024;

/** Admin-uploaded media (music beds, logos, thumbnail images). */
export function mediaRouter(app: AppContext): Router {
  const r = Router();
  r.use(readOrWrite);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 10 } });

  r.get('/', async (req, res) => {
    const q = parse(z.object({ kind: z.enum(['AUDIO', 'IMAGE']).optional() }), req.query);
    const items = await app.prisma.mediaAsset.findMany({
      where: { ownerId: user(req).id, source: 'uploaded', ...(q.kind ? { kind: q.kind } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    res.json({ items });
  });

  r.post('/', upload.single('file'), async (req, res) => {
    if (!req.file) throw new StudioError('validation', 'No file uploaded (field name "file")');
    const meta = parse(
      z.object({
        license: z.string().trim().min(2, 'Describe the licence/rights for this file').max(300),
        attribution: z.string().trim().max(300).optional(),
        sourceUrl: z.string().url().max(500).optional().or(z.literal('')),
      }),
      req.body,
    );
    const sniffed = sniffMime(req.file.buffer);
    if (!sniffed) throw new StudioError('validation', 'Unsupported file type. Allowed: PNG, JPEG, WEBP, MP3, WAV, OGG, FLAC, M4A');
    const u = user(req);
    const key = `uploads/${u.id}/${randomUUID()}.${sniffed.ext}`;
    await app.storage.putBuffer(key, req.file.buffer, sniffed.mime);
    const asset = await app.prisma.mediaAsset.create({
      data: {
        ownerId: u.id,
        kind: sniffed.kind,
        storageKey: key,
        originalName: req.file.originalname.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 200),
        mimeType: sniffed.mime,
        sizeBytes: req.file.size,
        source: 'uploaded',
        license: meta.license,
        attribution: meta.attribution ?? null,
        sourceUrl: meta.sourceUrl || null,
      },
    });
    await audit(app, {
      userId: u.id,
      action: 'media.upload',
      resourceType: 'media',
      resourceId: asset.id,
      metadata: { kind: sniffed.kind, size: req.file.size },
    });
    res.status(201).json(asset);
  });

  r.get('/:id/file', async (req, res) => {
    const asset = await app.prisma.mediaAsset.findFirst({ where: { id: param(req, 'id'), ownerId: user(req).id } });
    if (!asset) throw new StudioError('not_found', 'Media not found');
    await streamObject(app, req, res, asset.storageKey, { contentType: asset.mimeType });
  });

  r.delete('/:id', async (req, res) => {
    const asset = await app.prisma.mediaAsset.findFirst({ where: { id: param(req, 'id'), ownerId: user(req).id, source: 'uploaded' } });
    if (!asset) throw new StudioError('not_found', 'Media not found');
    await app.storage.delete(asset.storageKey);
    await app.prisma.mediaAsset.delete({ where: { id: asset.id } });
    res.status(204).end();
  });

  return r;
}
