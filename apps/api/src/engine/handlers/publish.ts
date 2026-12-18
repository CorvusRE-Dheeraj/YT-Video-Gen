import { StudioError } from '@studio/shared';
import { z } from 'zod';
import { notify } from '../../services/notifications.js';
import { type DemoFailureMode, uploadToYouTube } from '../../services/youtube-upload.js';
import { success, type NodeHandler } from '../types.js';
import { appendMediaCredits, requireContent } from './helpers.js';

const videoRef = z.object({
  generatedVideoId: z.string(),
  key: z.string(),
  durationSeconds: z.number(),
  isDemo: z.boolean().optional(),
});

export const approvalHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as { requireApproval: boolean; instructions: string };
  const video = videoRef.safeParse(ctx.input.video);
  if (!video.success) throw new StudioError('validation', 'Approval needs a rendered video from an upstream node');
  if (!cfg.requireApproval) {
    await ctx.log('info', 'Approval not required — continuing automatically');
    return success({ approval: { approved: true, automatic: true } });
  }
  const { prisma } = ctx.app;
  const approval = await prisma.approvalRequest.upsert({
    where: { executionId_nodeId: { executionId: ctx.executionId, nodeId: ctx.nodeId } },
    create: {
      executionId: ctx.executionId,
      nodeId: ctx.nodeId,
      generatedVideoId: video.data.generatedVideoId,
      instructions: cfg.instructions,
    },
    update: { status: 'PENDING', decidedAt: null },
  });
  await prisma.generatedVideo.update({ where: { id: video.data.generatedVideoId }, data: { status: 'PENDING_APPROVAL' } });
  await notify(ctx.app, {
    userId: ctx.ownerId,
    level: 'warn',
    title: 'Video waiting for approval',
    message: requireContent(ctx).title,
    link: `/videos/${video.data.generatedVideoId}`,
  });
  return { kind: 'wait_approval', approvalId: approval.id, output: { approval: { approvalId: approval.id, status: 'PENDING' } } };
};

interface YouTubeCfg {
  title: string;
  description: string;
  tags: unknown;
  categoryId: string;
  privacyStatus: 'private' | 'unlisted' | 'public';
  publishAt: string | null;
  madeForKids: boolean;
  containsSyntheticMedia: boolean;
  notifySubscribers: boolean;
  uploadThumbnail: boolean;
  demoFailureMode: DemoFailureMode;
}

/** YouTube rejects < and > in titles/descriptions; enforce documented limits. */
export function sanitiseMetadata(title: string, description: string, tags: unknown) {
  const cleanTitle = title.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Untitled video';
  let cleanDesc = description.replace(/[<>]/g, '');
  while (Buffer.byteLength(cleanDesc, 'utf8') > 5000) cleanDesc = cleanDesc.slice(0, -50);
  const rawTags = Array.isArray(tags) ? tags.map(String) : String(tags ?? '').split(',');
  const out: string[] = [];
  let len = 0;
  for (const t of rawTags.map((x) => x.replace(/[<>,"]/g, '').trim()).filter(Boolean)) {
    const cost = t.length + (t.includes(' ') ? 2 : 0) + (out.length ? 1 : 0);
    if (len + cost > 500) break;
    out.push(t);
    len += cost;
  }
  return { title: cleanTitle, description: cleanDesc, tags: out };
}

export const youtubeHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as YouTubeCfg;
  const video = videoRef.safeParse(ctx.input.video);
  if (!video.success) throw new StudioError('validation', 'YouTube Upload needs a rendered video');
  const content = requireContent(ctx);
  const overrides = (ctx.input.approval as { overrides?: { title?: string; description?: string } } | undefined)?.overrides ?? {};
  const meta = sanitiseMetadata(overrides.title || cfg.title, overrides.description || cfg.description, cfg.tags);
  const credits = z.array(z.string()).safeParse((ctx.input.visuals as { descriptionCredits?: unknown } | undefined)?.descriptionCredits);
  if (credits.success && credits.data.length) {
    meta.description = appendMediaCredits(meta.description, credits.data);
    await ctx.log('info', `Added ${credits.data.length} media credit line(s) to the description (licence attribution)`);
  }
  const publishAt = cfg.publishAt && !/\{\{/.test(cfg.publishAt) ? new Date(cfg.publishAt) : null;
  if (publishAt && (Number.isNaN(publishAt.getTime()) || publishAt < new Date())) {
    throw new StudioError('validation', 'Scheduled publish time must be a valid future date');
  }
  const thumb = (ctx.input.thumbnail as { key?: string } | undefined)?.key ?? null;
  if (cfg.privacyStatus === 'public' && !ctx.isDemo) {
    await ctx.log('warn', 'Privacy is PUBLIC: the video will be publicly visible if your API project is verified for public uploads');
  }
  if (video.data.isDemo && !ctx.isDemo) {
    await ctx.log('warn', 'This video contains demo placeholder media');
  }
  const cred = ctx.isDemo ? null : await ctx.credential(['youtube'], true);
  const outcome = await uploadToYouTube(ctx.app, {
    generatedVideoId: video.data.generatedVideoId,
    executionId: ctx.executionId,
    videoKey: video.data.key,
    thumbnailKey: thumb,
    credentialId: cred?.record.id ?? null,
    isDemo: ctx.isDemo,
    metadata: {
      ...meta,
      categoryId: cfg.categoryId,
      defaultLanguage: content.language,
      privacyStatus: cfg.privacyStatus,
      publishAt: publishAt?.toISOString() ?? null,
      selfDeclaredMadeForKids: cfg.madeForKids,
      containsSyntheticMedia: cfg.containsSyntheticMedia,
    },
    uploadThumbnail: cfg.uploadThumbnail,
    demoFailureMode: cfg.demoFailureMode,
    workDir: ctx.workDir,
    signal: ctx.signal,
    log: (l, m) => ctx.log(l, m),
    progress: (f, m) => ctx.progress(f, m),
  });
  return success({ youtube: outcome });
};

export const publishedHandler: NodeHandler = async (ctx) => {
  const video = videoRef.safeParse(ctx.input.video);
  if (!video.success) throw new StudioError('validation', 'Video Published needs a rendered video');
  const { prisma } = ctx.app;
  const [exec, gv] = await Promise.all([
    prisma.execution.findUniqueOrThrow({ where: { id: ctx.executionId } }),
    prisma.generatedVideo.findUniqueOrThrow({ where: { id: video.data.generatedVideoId } }),
  ]);
  const yt = ctx.input.youtube as
    | { videoId: string; url: string | null; uploadStatus: string; publicationStatus: string; simulated: boolean }
    | undefined;
  await prisma.generatedVideo.update({ where: { id: gv.id }, data: { estimatedCost: exec.estimatedCost } });
  const result = {
    executionId: exec.id,
    workflowId: exec.workflowId,
    generatedVideoId: gv.id,
    title: gv.title,
    videoKey: gv.videoPath,
    thumbnailKey: gv.thumbnailPath,
    generationStatus: gv.status,
    youtubeVideoId: yt?.videoId ?? null,
    youtubeUrl: yt?.url ?? null,
    uploadStatus: yt?.uploadStatus ?? 'NOT_UPLOADED',
    publicationStatus: yt?.publicationStatus ?? 'NOT_PUBLISHED',
    simulated: yt?.simulated ?? false,
    durationMs: exec.startedAt ? Date.now() - exec.startedAt.getTime() : null,
    estimatedCost: exec.estimatedCost,
    completedAt: new Date().toISOString(),
  };
  const headline = yt
    ? yt.simulated
      ? 'Simulated upload complete (demo — not on YouTube)'
      : yt.publicationStatus === 'PUBLIC'
        ? 'Video published publicly on YouTube'
        : `Video uploaded to YouTube (${yt.publicationStatus.toLowerCase()})`
    : 'Video generated (not uploaded)';
  await ctx.log('info', headline);
  await notify(ctx.app, {
    userId: ctx.ownerId,
    level: 'info',
    title: headline,
    message: gv.title,
    link: `/videos/${gv.id}`,
  });
  return success({ result });
};
