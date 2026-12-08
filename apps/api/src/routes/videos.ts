import { Router, type Request } from 'express';
import { StudioError, VIDEO_STATUSES, paginationQuerySchema } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { ExecutionRuntime } from '../engine/runtime.js';
import { readOrWrite } from '../http/auth.js';
import { streamObject } from '../http/media.js';
import { ownerScope, paginated, param, parse, user } from '../http/util.js';
import { json } from '../lib/prisma.js';
import { audit } from '../services/audit.js';
import { loadOwnedCredential } from '../services/credentials.js';
import { getMode } from '../services/system-config.js';

const listQuery = paginationQuerySchema.extend({
  status: z.enum(VIDEO_STATUSES).optional(),
  published: z.enum(['true', 'false']).optional(),
  workflowId: z.string().max(64).optional(),
  search: z.string().max(100).optional(),
});

function serializeUpload<T extends { bytesUploaded: bigint; totalBytes: bigint; uploadSession?: string | null }>(u: T) {
  const { uploadSession: _omit, ...rest } = u;
  return { ...rest, bytesUploaded: Number(u.bytesUploaded), totalBytes: Number(u.totalBytes) };
}

export function videosRouter(app: AppContext, runtime: ExecutionRuntime): Router {
  const r = Router();
  r.use(readOrWrite);

  const load = async (req: Request) => {
    const scope = ownerScope(req);
    const v = await app.prisma.generatedVideo.findFirst({
      where: { id: param(req, 'id'), ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}) },
      include: {
        uploads: true,
        workflow: { select: { id: true, name: true } },
        execution: { select: { id: true, status: true, estimatedCost: true, isDemo: true } },
      },
    });
    if (!v) throw new StudioError('not_found', 'Video not found');
    return v;
  };

  r.get('/', async (req, res) => {
    const q = parse(listQuery, req.query);
    const scope = ownerScope(req);
    const where = {
      ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.workflowId ? { workflowId: q.workflowId } : {}),
      ...(q.search ? { title: { contains: q.search, mode: 'insensitive' as const } } : {}),
      ...(q.published === 'true' ? { uploads: { some: { uploadStatus: 'UPLOADED' as const } } } : {}),
      ...(q.published === 'false' ? { uploads: { none: { uploadStatus: 'UPLOADED' as const } } } : {}),
    };
    const [items, total] = await Promise.all([
      app.prisma.generatedVideo.findMany({
        where,
        orderBy: { createdAt: q.order },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: { uploads: true, workflow: { select: { id: true, name: true } } },
      }),
      app.prisma.generatedVideo.count({ where }),
    ]);
    res.json(
      paginated(
        items.map((v) => ({ ...v, uploads: v.uploads.map(serializeUpload) })),
        total,
        q.page,
        q.pageSize,
      ),
    );
  });

  r.get('/:id', async (req, res) => {
    const v = await load(req);
    const approval = await app.prisma.approvalRequest.findFirst({ where: { generatedVideoId: v.id }, orderBy: { createdAt: 'desc' } });
    res.json({ ...v, uploads: v.uploads.map(serializeUpload), approval });
  });

  r.patch('/:id', async (req, res) => {
    const v = await load(req);
    const body = parse(
      z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .regex(/^[^<>]*$/, 'Title cannot contain < or >')
          .optional(),
        description: z
          .string()
          .max(5000)
          .regex(/^[^<>]*$/, 'Description cannot contain < or >')
          .optional(),
        tags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
      }),
      req.body,
    );
    if (v.uploads.some((u) => u.uploadStatus === 'UPLOADED' && !u.isSimulated)) {
      throw new StudioError('conflict', 'This video is already on YouTube; edit its metadata in YouTube Studio');
    }
    const updated = await app.prisma.generatedVideo.update({
      where: { id: v.id },
      data: {
        ...(body.title ? { title: body.title } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.tags ? { tags: json(body.tags) } : {}),
      },
    });
    await audit(app, { userId: user(req).id, action: 'video.update', resourceType: 'video', resourceId: v.id });
    res.json(updated);
  });

  r.get('/:id/preview', async (req, res) => {
    const v = await load(req);
    if (!v.videoPath) throw new StudioError('not_found', 'Video has not been rendered yet');
    await streamObject(app, req, res, v.videoPath, { contentType: 'video/mp4' });
  });

  r.get('/:id/download', async (req, res) => {
    const v = await load(req);
    if (!v.videoPath) throw new StudioError('not_found', 'Video has not been rendered yet');
    await audit(app, { userId: user(req).id, action: 'video.download', resourceType: 'video', resourceId: v.id });
    await streamObject(app, req, res, v.videoPath, { contentType: 'video/mp4', downloadName: `${v.title}.mp4` });
  });

  r.get('/:id/thumbnail', async (req, res) => {
    const v = await load(req);
    if (!v.thumbnailPath) throw new StudioError('not_found', 'No thumbnail');
    await streamObject(app, req, res, v.thumbnailPath, { contentType: 'image/jpeg' });
  });

  r.get('/:id/subtitles', async (req, res) => {
    const v = await load(req);
    const q = parse(z.object({ format: z.enum(['srt', 'vtt']).default('srt'), download: z.enum(['0', '1']).default('1') }), req.query);
    const key = q.format === 'vtt' ? v.vttPath : v.subtitlePath;
    if (!key) throw new StudioError('not_found', 'No subtitles for this video');
    await streamObject(app, req, res, key, {
      contentType: q.format === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8',
      ...(q.download === '1' ? { downloadName: `${v.title}.${q.format}` } : {}),
    });
  });

  const decide = (decision: 'APPROVED' | 'REJECTED' | 'REGENERATE') => async (req: Request, res: import('express').Response) => {
    const v = await load(req);
    const body = parse(
      z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .regex(/^[^<>]*$/)
          .optional(),
        description: z
          .string()
          .max(5000)
          .regex(/^[^<>]*$/)
          .optional(),
        comment: z.string().max(1000).optional(),
      }),
      req.body ?? {},
    );
    const approval = await app.prisma.approvalRequest.findFirst({ where: { generatedVideoId: v.id, status: 'PENDING' } });
    if (!approval) throw new StudioError('conflict', 'This video is not waiting for approval');
    const u = user(req);
    const result = await runtime.resolveApproval(
      approval.id,
      decision,
      u.id,
      { ...(body.title ? { title: body.title } : {}), ...(body.description ? { description: body.description } : {}) },
      body.comment,
    );
    await audit(app, {
      userId: u.id,
      action: `video.${decision.toLowerCase()}`,
      resourceType: 'video',
      resourceId: v.id,
      metadata: { ...result },
    });
    res.json(result);
  };

  r.post('/:id/approve', decide('APPROVED'));
  r.post('/:id/reject', decide('REJECTED'));
  r.post('/:id/regenerate', decide('REGENERATE'));

  /**
   * Manually publish a rendered video. If the video's execution failed at the
   * upload step, the execution is retried from its checkpoint instead.
   */
  r.post('/:id/publish', async (req, res) => {
    const v = await load(req);
    const body = parse(
      z.object({
        credentialId: z.string().max(64).nullable().optional(),
        privacyStatus: z.enum(['private', 'unlisted', 'public']).default('private'),
      }),
      req.body ?? {},
    );
    const u = user(req);
    if (!v.videoPath || !['RENDERED', 'APPROVED'].includes(v.status))
      throw new StudioError('conflict', `Video cannot be published in status ${v.status}`);
    const upload = v.uploads[0];
    if (upload?.uploadStatus === 'UPLOADED' && !upload.isSimulated)
      throw new StudioError('conflict', 'Video is already uploaded to YouTube');
    const mode = await getMode(app);
    if (!mode.demoMode) {
      if (!body.credentialId) throw new StudioError('validation', 'Select a YouTube account');
      const cred = await loadOwnedCredential(app, body.credentialId, u.id);
      if (cred.provider !== 'youtube') throw new StudioError('validation', 'Not a YouTube credential');
      // A previous simulated upload record must not block a real one.
      if (upload?.isSimulated) await app.prisma.youTubeUpload.delete({ where: { id: upload.id } });
    } else if (upload?.uploadStatus === 'UPLOADED') {
      throw new StudioError('conflict', 'Already uploaded (simulated). Switch to real mode to upload to YouTube.');
    }
    if (['FAILED', 'CANCELLED'].includes(v.execution.status)) {
      const nodes = await app.prisma.nodeExecution.findMany({ where: { executionId: v.executionId, nodeType: 'publish.youtube' } });
      if (nodes.some((n) => n.status === 'FAILED' || n.status === 'CANCELLED')) {
        const retry = await runtime.retry(v.executionId, u.id);
        await audit(app, {
          userId: u.id,
          action: 'video.publish',
          resourceType: 'video',
          resourceId: v.id,
          metadata: { via: 'retry', executionId: retry.execution.id },
        });
        return res.status(202).json({ queued: true, executionId: retry.execution.id });
      }
    }
    await app.dispatcher.enqueue('upload', {
      kind: 'publish-video',
      videoId: v.id,
      userId: u.id,
      credentialId: body.credentialId ?? null,
      privacyStatus: body.privacyStatus,
    });
    await audit(app, {
      userId: u.id,
      action: 'video.publish',
      resourceType: 'video',
      resourceId: v.id,
      metadata: { privacyStatus: body.privacyStatus },
    });
    res.status(202).json({ queued: true });
  });

  /**
   * After verifying in YouTube Studio that an UNCERTAIN/FAILED upload did not
   * create a video, an admin can reset the record to allow a fresh upload.
   */
  r.post('/:id/reset-upload', async (req, res) => {
    const v = await load(req);
    const upload = v.uploads[0];
    if (!upload) throw new StudioError('not_found', 'No upload record');
    if (upload.uploadStatus === 'UPLOADED') throw new StudioError('conflict', 'Upload completed; nothing to reset');
    parse(z.object({ confirm: z.literal(true) }), req.body ?? {});
    await app.prisma.youTubeUpload.delete({ where: { id: upload.id } });
    await audit(app, {
      userId: user(req).id,
      action: 'video.reset_upload',
      resourceType: 'video',
      resourceId: v.id,
      metadata: { previousStatus: upload.uploadStatus },
    });
    res.status(204).end();
  });

  return r;
}
