import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GoogleVideoProvider, PexelsClient, orientationFor, splitDuration } from '@studio/provider-adapters';
import { StudioError, estimateVideoGenerationCost } from '@studio/shared';
import { json } from '../../lib/prisma.js';
import { probe } from '../../media/ffmpeg.js';
import { createDemoClip } from '../../media/pipeline.js';
import type { NodeContext } from '../types.js';
import { success, type NodeHandler } from '../types.js';
import { type ClipsOutput, frameFor, requireContent, saveAsset, sleep } from './helpers.js';

interface VideoCfg {
  provider: 'demo' | 'google_video' | 'stock_video' | 'stock_images';
  model: string;
  resolution: '720p' | '1080p';
  maxClipSeconds: number;
  pollIntervalSeconds: number;
  providerTimeoutMinutes: number;
  stockQuerySuffix: string;
}

/** Turn a long visual prompt into a short stock-search query. */
export function stockQuery(visualPrompt: string, suffix: string): string {
  const stop = new Set([
    'a',
    'an',
    'the',
    'of',
    'and',
    'with',
    'in',
    'on',
    'for',
    'to',
    'showing',
    'shot',
    'scene',
    'video',
    'clean',
    'motion',
    'graphic',
    'illustrating',
  ]);
  const words = visualPrompt
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w));
  return [...words.slice(0, 5), suffix].join(' ').trim() || 'technology';
}

export const videoGenerationHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as VideoCfg;
  const content = requireContent(ctx);
  const frame = frameFor(content.aspectRatio);
  const provider = ctx.isDemo ? 'demo' : cfg.provider;
  if (ctx.isDemo && cfg.provider !== 'demo') {
    await ctx.log('info', `DEMO MODE: using the local demo renderer instead of "${cfg.provider}" (no external requests)`);
  }
  const clips: ClipsOutput = [];
  const total = content.scenes.length;

  if (provider === 'demo') {
    // Demo clips are rendered at a reduced size to keep things fast; Rendering scales them up.
    const small = { width: Math.round(frame.width / 2 / 2) * 2, height: Math.round(frame.height / 2 / 2) * 2, fps: 30 };
    for (const [i, scene] of content.scenes.entries()) {
      ctx.throwIfCancelled();
      const file = `scene-${scene.sceneId}.mp4`;
      await createDemoClip(ctx.workDir, file, {
        ...small,
        duration: scene.durationSeconds,
        index: i,
        label: `Scene ${scene.sceneId}: ${scene.visualPrompt}`,
        signal: ctx.signal,
      });
      const saved = await saveAsset(ctx, path.join(ctx.workDir, file), {
        name: file,
        kind: 'CLIP',
        mimeType: 'video/mp4',
        source: 'demo',
        license: 'Generated locally (no third-party content)',
        durationSeconds: scene.durationSeconds,
        width: small.width,
        height: small.height,
        isDemo: true,
      });
      clips.push({
        sceneId: scene.sceneId,
        part: 0,
        key: saved.key,
        kind: 'video',
        durationSeconds: scene.durationSeconds,
        source: 'demo',
        attribution: null,
        license: 'Generated locally',
        isDemo: true,
      });
      await ctx.progress((i + 1) / total, `Scene ${i + 1}/${total}`);
    }
    return success({ clips, visuals: { provider: 'demo', isDemo: true } });
  }

  if (provider === 'google_video') {
    const cred = await ctx.credential<{ apiKey: string }>(['gemini'], true);
    const client = new GoogleVideoProvider(cred!.data.apiKey);
    // Provider supports 16:9 and 9:16; square output is generated as 16:9 and centre-cropped during rendering.
    const aspect = content.aspectRatio === '9:16' ? '9:16' : '16:9';
    const plan = content.scenes.flatMap((scene) =>
      splitDuration(scene.durationSeconds, cfg.maxClipSeconds).map((d, part) => ({ scene, part, d })),
    );
    for (const [i, item] of plan.entries()) {
      ctx.throwIfCancelled();
      const key = `scene-${item.scene.sceneId}-part-${item.part}`;
      const clip = await generateGoogleClip(ctx, client, cfg, key, {
        model: cfg.model || ctx.app.env.GOOGLE_VIDEO_MODEL,
        prompt: `${item.scene.visualPrompt}. No text overlays, no captions, no logos.`,
        durationSeconds: item.d,
        aspectRatio: aspect,
        resolution: cfg.resolution,
      });
      clips.push({
        sceneId: item.scene.sceneId,
        part: item.part,
        key: clip.key,
        kind: 'video',
        durationSeconds: clip.duration,
        source: 'google_video',
        attribution: 'AI-generated (Google)',
        license: 'Generated content',
        isDemo: false,
      });
      await ctx.progress((i + 1) / plan.length, `Clip ${i + 1}/${plan.length}`);
    }
    return success({ clips, visuals: { provider: 'google_video', model: cfg.model, isDemo: false, syntheticMedia: true } });
  }

  // Stock media (Pexels)
  const cred = await ctx.credential<{ apiKey: string }>(['pexels'], true);
  const pexels = new PexelsClient(cred!.data.apiKey);
  const orientation = orientationFor(content.aspectRatio);
  for (const [i, scene] of content.scenes.entries()) {
    ctx.throwIfCancelled();
    const query = stockQuery(scene.visualPrompt, cfg.stockQuerySuffix);
    let asset = provider === 'stock_video' ? await pexels.searchVideo(query, orientation, 3) : await pexels.searchPhoto(query, orientation);
    if (!asset && provider === 'stock_video') asset = await pexels.searchPhoto(query, orientation);
    if (!asset) asset = await pexels.searchPhoto(stockQuery(content.title, ''), orientation);
    if (!asset) throw new StudioError('not_found', `No licensed stock media found for scene ${scene.sceneId} ("${query}")`);
    const data = await pexels.download(asset);
    const ext = asset.kind === 'video' ? 'mp4' : 'jpg';
    const file = `scene-${scene.sceneId}.${ext}`;
    await writeFile(path.join(ctx.workDir, file), data);
    await ctx.chargeUsage({
      provider: 'pexels',
      operation: `search+download ${asset.kind}`,
      estimatedCost: ctx.pricing.stockMediaPerRequest,
    });
    const saved = await saveAsset(ctx, path.join(ctx.workDir, file), {
      name: file,
      kind: asset.kind === 'video' ? 'CLIP' : 'IMAGE',
      mimeType: asset.kind === 'video' ? 'video/mp4' : 'image/jpeg',
      source: 'stock',
      license: asset.license,
      attribution: asset.attribution,
      sourceUrl: asset.pageUrl,
      width: asset.width,
      height: asset.height,
      ...(asset.durationSeconds ? { durationSeconds: asset.durationSeconds } : {}),
    });
    clips.push({
      sceneId: scene.sceneId,
      part: 0,
      key: saved.key,
      kind: asset.kind,
      durationSeconds: scene.durationSeconds,
      source: 'pexels',
      attribution: asset.attribution,
      license: asset.license,
      isDemo: false,
    });
    await ctx.log('info', `Scene ${scene.sceneId}: ${asset.attribution} (${asset.pageUrl})`);
    await ctx.progress((i + 1) / total, `Scene ${i + 1}/${total}`);
  }
  return success({ clips, visuals: { provider: 'pexels', isDemo: false } });
};

/**
 * Generate (or resume) one clip. Operation ids are persisted in
 * ProviderOperation so a retried/restarted node polls the existing operation
 * instead of paying for a new one.
 */
async function generateGoogleClip(
  ctx: NodeContext,
  client: GoogleVideoProvider,
  cfg: VideoCfg,
  operationKey: string,
  req: Parameters<GoogleVideoProvider['submit']>[0],
): Promise<{ key: string; duration: number }> {
  const { prisma } = ctx.app;
  const where = { executionId_nodeId_operationKey: { executionId: ctx.executionId, nodeId: ctx.nodeId, operationKey } };
  let op = await prisma.providerOperation.findUnique({ where });
  if (op?.status === 'SUCCEEDED') {
    const r = op.result as { key: string; duration: number } | null;
    if (r?.key && (await ctx.app.storage.stat(r.key))) {
      await ctx.log('info', `${operationKey}: reusing completed clip`);
      return r;
    }
  }
  if (!op || op.status === 'FAILED' || !op.externalId) {
    await ctx.assertBudget(estimateVideoGenerationCost(ctx.pricing, req.durationSeconds));
    const externalId = await client.submit(req);
    op = await prisma.providerOperation.upsert({
      where,
      create: { executionId: ctx.executionId, nodeId: ctx.nodeId, provider: 'google_video', operationKey, externalId, status: 'PENDING' },
      update: { externalId, status: 'PENDING', errorMessage: null, result: json(null) },
    });
    await ctx.chargeUsage({
      provider: 'google_video',
      operation: `generate ${req.durationSeconds}s clip`,
      generatedSeconds: req.durationSeconds,
      estimatedCost: estimateVideoGenerationCost(ctx.pricing, req.durationSeconds),
    });
    await ctx.log('info', `${operationKey}: submitted (operation ${externalId})`);
  } else {
    await ctx.log('info', `${operationKey}: resuming pending operation ${op.externalId}`);
  }

  await ctx.setWaitingForProvider(true);
  const deadline = Date.now() + cfg.providerTimeoutMinutes * 60_000;
  try {
    while (Date.now() < deadline) {
      ctx.throwIfCancelled();
      const r = await client.poll(op.externalId!);
      if (r.state === 'pending') {
        await sleep(cfg.pollIntervalSeconds * 1000, ctx.signal);
        continue;
      }
      if (r.state === 'failed') {
        await prisma.providerOperation.update({ where: { id: op.id }, data: { status: 'FAILED', errorMessage: r.error } });
        throw new StudioError('provider', `Video generation failed for ${operationKey}: ${r.error}`);
      }
      const data = r.data ?? (r.uri ? await client.download(r.uri) : null);
      if (!data?.length) throw new StudioError('provider', 'Video generation returned an empty file');
      const file = `${operationKey}.mp4`;
      await writeFile(path.join(ctx.workDir, file), data);
      const info = await probe(path.join(ctx.workDir, file));
      const saved = await saveAsset(ctx, path.join(ctx.workDir, file), {
        name: file,
        kind: 'CLIP',
        mimeType: r.mimeType,
        source: 'generated',
        license: 'AI-generated content',
        attribution: `Generated with ${req.model}`,
        durationSeconds: info.durationSeconds,
        ...(info.video ? { width: info.video.width, height: info.video.height } : {}),
      });
      const result = { key: saved.key, duration: info.durationSeconds };
      await prisma.providerOperation.update({ where: { id: op.id }, data: { status: 'SUCCEEDED', result: json(result) } });
      return result;
    }
    throw new StudioError(
      'timeout',
      `Video provider did not finish ${operationKey} within ${cfg.providerTimeoutMinutes} minutes (operation kept; a retry will resume polling)`,
    );
  } finally {
    await ctx.setWaitingForProvider(false);
  }
}
