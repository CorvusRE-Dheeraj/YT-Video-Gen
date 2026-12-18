import { copyFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type CommonsChoice,
  type CommonsFile,
  type CommonsOrientation,
  GoogleVideoProvider,
  PIXABAY_LICENSE,
  PexelsClient,
  PixabayClient,
  type StillMotion,
  type StockAsset,
  WIKIMEDIA_IMAGE_MAX_BYTES,
  WIKIMEDIA_VIDEO_MAX_BYTES,
  WikimediaClient,
  type WikimediaGate,
  commonsCreditLine,
  commonsDisplayTitle,
  eligibleItems,
  fitFilter,
  imageChoiceToAsset,
  isWikimediaUnavailable,
  libraryTokenize,
  orientationFor,
  parseCommonsPages,
  pixabayKeywords,
  pixabayQueries,
  rankCommonsImages,
  rankCommonsVideos,
  rankImages,
  rankVideos,
  selectLibraryMedia,
  simplifySearchKeyword,
  splitDuration,
  stillMotionFilter,
  stillMotionFor,
  trimWindow,
  videoChoiceToAsset,
  wikimediaUserAgent,
} from '@studio/provider-adapters';
import { StudioError, type VideoContent, estimateVideoGenerationCost, toStudioError } from '@studio/shared';
import { json } from '../../lib/prisma.js';
import { probe, runFfmpeg } from '../../media/ffmpeg.js';
import { createDemoClip } from '../../media/pipeline.js';
import { listLibraryAssets, toLibraryItem } from '../../services/media-library.js';
import { cachedProviderResponses, databaseResponseCache } from '../../services/provider-cache.js';
import { getProviderPolicy } from '../../services/system-config.js';
import type { NodeContext } from '../types.js';
import { success, type NodeHandler } from '../types.js';
import { type ClipsOutput, frameFor, requireContent, saveAsset, sleep } from './helpers.js';

interface VideoCfg {
  provider: 'demo' | 'local_library' | 'google_video' | 'stock_video' | 'stock_images' | 'pixabay_video' | 'pixabay_images' | 'wikimedia';
  model: string;
  resolution: '720p' | '1080p';
  maxClipSeconds: number;
  pollIntervalSeconds: number;
  providerTimeoutMinutes: number;
  stockQuerySuffix: string;
  stockImageFallback: boolean;
  pixabayVideoType: 'all' | 'film' | 'animation';
  stockSafeSearch: boolean;
  maxStockRequests: number;
  libraryCategory: string;
  libraryAllowImages: boolean;
  libraryRequireMatch: boolean;
  wikimediaAllowImages: boolean;
  wikimediaMaxRequests: number;
  wikimediaFallback: 'local_library' | 'none';
  wikimediaRetryDelayMinutes: number;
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
  // The local library is the user's own files on this machine: no external request and no cost,
  // so it runs in demo mode too (like Piper TTS) and produces real footage.
  if (cfg.provider === 'local_library') return libraryClips(ctx, cfg, content);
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

  if (provider === 'pixabay_video' || provider === 'pixabay_images') {
    return pixabayClips(ctx, cfg, content, provider === 'pixabay_video' ? 'video' : 'images');
  }

  if (provider === 'wikimedia') return wikimediaClips(ctx, cfg, content);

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

// ---------------------------------------------------------------------------
// Local Stock Media Library
// ---------------------------------------------------------------------------

/** Runs of the same workflow whose picks are avoided when an equally good alternative exists. */
const LIBRARY_RECENT_RUNS = 3;

interface LibrarySelectionOutput {
  sceneId: number;
  assetId: string;
  title: string | null;
  kind: 'video' | 'image';
  relevance: number;
  matchedTerms: string[];
  reason: 'keyword_match' | 'best_available';
  startSeconds: number | null;
  seconds: number | null;
}

async function recentlyUsedLibraryItems(ctx: NodeContext): Promise<Set<string>> {
  const rows = await ctx.app.prisma.nodeExecution.findMany({
    where: {
      nodeType: 'video.generate',
      status: 'SUCCESS',
      executionId: { not: ctx.executionId },
      execution: { workflowId: ctx.workflowId },
    },
    orderBy: { completedAt: 'desc' },
    take: LIBRARY_RECENT_RUNS,
    select: { output: true },
  });
  const ids = new Set<string>();
  for (const r of rows) {
    const sel = (r.output as { visuals?: { selections?: { assetId?: unknown }[] } } | null)?.visuals?.selections ?? [];
    for (const s of sel) if (typeof s.assetId === 'string') ids.add(s.assetId);
  }
  return ids;
}

async function libraryClips(ctx: NodeContext, cfg: VideoCfg, content: VideoContent) {
  const frame = frameFor(content.aspectRatio);
  const category = cfg.libraryCategory.trim().toLowerCase();
  if (ctx.isDemo)
    await ctx.log('info', 'Local Stock Media Library: your own uploaded files are used in demo mode too (local, no external requests)');

  const assets = await listLibraryAssets(ctx.app, ctx.ownerId);
  const byId = new Map(assets.map((a) => [a.id, a]));
  const items = assets.map(toLibraryItem);
  const eligible = eligibleItems(items, { allowImages: cfg.libraryAllowImages, category });
  if (!eligible.length) {
    throw new StudioError(
      'validation',
      `The Local Stock Media Library has no usable ${cfg.libraryAllowImages ? 'videos or photos' : 'videos'}${category ? ` in category "${category}"` : ''}. Upload licensed media under Settings → Media library.`,
    );
  }

  const recentlyUsed = await recentlyUsedLibraryItems(ctx);
  const scenes = content.scenes.map((s) => ({
    sceneId: s.sceneId,
    visualPrompt: s.visualPrompt,
    narration: s.narration,
    durationSeconds: s.durationSeconds,
  }));
  const picks = selectLibraryMedia(eligible, scenes, {
    aspect: content.aspectRatio,
    minShortSide: cfg.resolution === '1080p' ? 1080 : 720,
    allowImages: cfg.libraryAllowImages,
    category,
    requireMatch: cfg.libraryRequireMatch,
    seed: ctx.executionId,
    recentlyUsed,
    extraKeywords: cfg.stockQuerySuffix,
    title: content.title,
  });
  if (picks.length < scenes.length) {
    const missing = scenes.filter((s) => !picks.some((p) => p.sceneId === s.sceneId));
    throw new StudioError(
      'not_found',
      `No library media matches ${missing.length} scene(s) and "Fail when a scene matches no tags" is on: ${missing
        .slice(0, 5)
        .map((s) => `scene ${s.sceneId} ("${s.visualPrompt.slice(0, 80)}")`)
        .join('; ')}. Add media tagged with these topics or turn the option off.`,
    );
  }
  await ctx.log(
    'info',
    `Local Stock Media Library: ${eligible.length} usable item(s)${category ? ` in "${category}"` : ''}; ${recentlyUsed.size} item(s) used by the last ${LIBRARY_RECENT_RUNS} run(s) are avoided when possible`,
  );

  const clips: ClipsOutput = [];
  const selections: LibrarySelectionOutput[] = [];
  const total = content.scenes.length;
  for (const [i, scene] of content.scenes.entries()) {
    ctx.throwIfCancelled();
    const pick = picks.find((p) => p.sceneId === scene.sceneId)!;
    const asset = byId.get(pick.item.id)!;
    const label = asset.title ?? asset.originalName ?? asset.id;
    if (!(await ctx.app.storage.stat(asset.storageKey))) {
      throw new StudioError(
        'not_found',
        `Library file "${label}" is missing from storage. Remove it under Settings → Media library and upload it again.`,
      );
    }
    const isVideo = pick.item.kind === 'video';
    const ext = isVideo ? '.mp4' : path.extname(asset.storageKey) || '.jpg';
    const src = `library-src-${scene.sceneId}${ext}`;
    await ctx.app.storage.downloadToFile(asset.storageKey, path.join(ctx.workDir, src));

    let name: string;
    let window: { start: number; duration: number; loops: boolean } | null = null;
    if (isVideo) {
      // Narration can run longer than the planned scene length, so keep headroom; Rendering cuts to the final timeline.
      const wanted = Math.min(90, scene.durationSeconds * 1.6 + 2);
      window = trimWindow(asset.durationSeconds ?? 0, wanted, `${ctx.executionId}:${scene.sceneId}`);
      name = `scene-${scene.sceneId}.mp4`;
      const input = window.loops ? ['-stream_loop', '-1', '-i', src] : ['-ss', window.start.toFixed(3), '-i', src];
      await runFfmpeg(
        [
          ...input,
          '-t',
          window.duration.toFixed(3),
          '-an',
          '-vf',
          fitFilter(frame.width, frame.height, 30),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-movflags',
          '+faststart',
          name,
        ],
        { cwd: ctx.workDir, signal: ctx.signal, timeoutMs: 10 * 60_000 },
      );
    } else {
      name = `scene-${scene.sceneId}${ext}`;
      await copyFile(path.join(ctx.workDir, src), path.join(ctx.workDir, name));
    }
    await rm(path.join(ctx.workDir, src), { force: true });

    const attribution = asset.attribution ?? `${label} (your media library)`;
    const saved = await saveAsset(ctx, path.join(ctx.workDir, name), {
      name,
      kind: isVideo ? 'CLIP' : 'IMAGE',
      mimeType: isVideo ? 'video/mp4' : asset.mimeType,
      source: 'library',
      license: asset.license ?? 'Uploaded to the media library',
      attribution,
      ...(asset.sourceUrl ? { sourceUrl: asset.sourceUrl } : {}),
      ...(isVideo ? { durationSeconds: window!.duration, width: frame.width, height: frame.height } : {}),
      ...(!isVideo && asset.width && asset.height ? { width: asset.width, height: asset.height } : {}),
      isDemo: false,
    });
    clips.push({
      sceneId: scene.sceneId,
      part: 0,
      key: saved.key,
      kind: pick.item.kind,
      durationSeconds: scene.durationSeconds,
      source: 'local_library',
      attribution,
      license: asset.license,
      sourceUrl: asset.sourceUrl,
      isDemo: false,
    });
    selections.push({
      sceneId: scene.sceneId,
      assetId: asset.id,
      title: asset.title,
      kind: pick.item.kind,
      relevance: pick.relevance,
      matchedTerms: pick.matchedTerms,
      reason: pick.reason,
      startSeconds: window ? window.start : null,
      seconds: window ? window.duration : null,
    });
    await ctx.log(
      'info',
      `Scene ${scene.sceneId}: "${label}" (${pick.item.kind}${
        pick.reason === 'keyword_match' ? `, matched ${pick.matchedTerms.slice(0, 6).join(', ')}` : ', no tag match: best available'
      }${window ? `, ${window.loops ? 'looped' : `from ${window.start.toFixed(1)} s`} for ${window.duration.toFixed(1)} s` : ''})`,
    );
    await ctx.progress((i + 1) / total, `Scene ${i + 1}/${total}`);
  }
  const unmatched = selections.filter((s) => s.reason === 'best_available').length;
  if (unmatched)
    await ctx.log(
      'warn',
      `${unmatched} of ${total} scene(s) had no tag match and used the best available media. Add tags for better matches.`,
    );
  return success({
    clips,
    visuals: {
      provider: 'local_library',
      isDemo: false,
      selections,
      credits: [
        ...new Map(
          clips.map((c) => [`${c.attribution}|${c.sourceUrl ?? ''}`, { attribution: c.attribution, url: c.sourceUrl ?? null }]),
        ).values(),
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// Pixabay
// ---------------------------------------------------------------------------

/** Triggers that start a run without a person (Pixabay asks for human requests, not automated queries). */
const UNATTENDED_TRIGGERS = new Set(['SCHEDULE', 'WEBHOOK']);
const PIXABAY_VIDEO_MAX_BYTES = 200 * 1024 * 1024;
const PIXABAY_IMAGE_MAX_BYTES = 25 * 1024 * 1024;
/** Candidates tried per search before moving on (e.g. when a file is unavailable or invalid). */
const CANDIDATES_PER_SEARCH = 3;

interface PixabaySceneMedia {
  asset: StockAsset;
  /** File name inside the node work dir. */
  file: string;
  mimeType: string;
}

/** Throws unless this run may use Pixabay: runs started by a person always may; scheduled/webhook runs need recorded permission. */
export async function assertPixabayRunAllowed(ctx: NodeContext): Promise<void> {
  if (!UNATTENDED_TRIGGERS.has(ctx.trigger.type)) return;
  const policy = await getProviderPolicy(ctx.app);
  if (!policy.pixabayAutomatedUse) {
    throw new StudioError(
      'permission',
      `Pixabay is only used in runs started by a person. Its API terms ask for real human requests rather than automated queries, so ${ctx.trigger.type.toLowerCase()} runs stay disabled until Pixabay grants permission and an admin enables automated use under Settings → General. Start this workflow manually or choose another visuals provider.`,
    );
  }
  await ctx.log('info', `Pixabay automated use permitted by an admin (${policy.pixabayPermissionReference})`);
}

async function pixabayClips(ctx: NodeContext, cfg: VideoCfg, content: VideoContent, mode: 'video' | 'images') {
  await assertPixabayRunAllowed(ctx);
  const cred = await ctx.credential<{ apiKey: string }>(['pixabay'], true);
  const client = new PixabayClient(cred!.data.apiKey, {
    cache: databaseResponseCache(ctx.app, 'pixabay'),
    maxRequests: cfg.maxStockRequests,
    signal: ctx.signal,
  });
  const frame = frameFor(content.aspectRatio);
  const orientation = orientationFor(content.aspectRatio);
  const minShortSide = cfg.resolution === '1080p' ? 1080 : 720;
  const safeSearch = cfg.stockSafeSearch;
  const used = new Set<number>();
  const media = new Map<number, PixabaySceneMedia>();
  let capped = false;
  const total = content.scenes.length;

  for (const [i, scene] of content.scenes.entries()) {
    ctx.throwIfCancelled();
    const before = client.requestsSent;
    const queries = pixabayQueries(scene.visualPrompt, content.title, cfg.stockQuerySuffix);
    let found: PixabaySceneMedia | null = null;

    if (mode === 'video' && !capped) {
      for (const q of queries) {
        const r = await client.searchVideos({ q, videoType: cfg.pixabayVideoType, safeSearch, minShortSide });
        if (r.capped) {
          capped = true;
          break;
        }
        const ranked = rankVideos(r.hits, {
          orientation,
          minShortSide,
          sceneSeconds: scene.durationSeconds,
          used,
          maxBytes: PIXABAY_VIDEO_MAX_BYTES,
        });
        for (const choice of ranked.slice(0, CANDIDATES_PER_SEARCH)) {
          found = await obtainPixabayMedia(ctx, client, videoChoiceToAsset(choice), scene.sceneId);
          if (found) {
            if (!choice.meetsResolution)
              await ctx.log(
                'warn',
                `Scene ${scene.sceneId}: best match is ${choice.rendition.width}x${choice.rendition.height}, below ${cfg.resolution}`,
              );
            break;
          }
        }
        if (found) break;
      }
    }

    if (!found && !capped && (mode === 'images' || cfg.stockImageFallback)) {
      if (mode === 'video') await ctx.log('info', `Scene ${scene.sceneId}: no suitable ${orientation} video found; looking for a photo`);
      for (const q of queries) {
        const r = await client.searchImages({ q, orientation, safeSearch, minWidth: frame.width, minHeight: frame.height });
        if (r.capped) {
          capped = true;
          break;
        }
        for (const choice of rankImages(r.hits, { orientation, used }).slice(0, CANDIDATES_PER_SEARCH)) {
          found = await obtainPixabayMedia(ctx, client, imageChoiceToAsset(choice), scene.sceneId);
          if (found) break;
        }
        if (found) break;
      }
    }

    const sent = client.requestsSent - before;
    if (sent > 0) {
      await ctx.chargeUsage({
        provider: 'pixabay',
        operation: `search (${sent} API request${sent === 1 ? '' : 's'})`,
        estimatedCost: ctx.pricing.stockMediaPerRequest * sent,
      });
    }
    if (found) {
      used.add(found.asset.id);
      media.set(scene.sceneId, found);
      await ctx.log('info', `Scene ${scene.sceneId}: ${found.asset.attribution} (${found.asset.pageUrl})`);
    } else if (capped) {
      await ctx.log(
        'warn',
        `Scene ${scene.sceneId}: request cap of ${cfg.maxStockRequests} Pixabay API requests reached; reusing footage found earlier`,
      );
    } else {
      await ctx.log(
        'warn',
        `Scene ${scene.sceneId}: no suitable Pixabay media for "${queries.join('" / "')}"; reusing footage from another scene`,
      );
    }
    await ctx.progress((i + 1) / total, `Scene ${i + 1}/${total}`);
  }

  const pool = content.scenes.map((s) => media.get(s.sceneId)).filter((m): m is PixabaySceneMedia => Boolean(m));
  if (!pool.length) {
    throw capped
      ? new StudioError(
          'validation',
          `Pixabay request cap (${cfg.maxStockRequests}) reached before any footage was found. Raise "Max Pixabay API requests per run".`,
        )
      : new StudioError(
          'not_found',
          'No suitable Pixabay footage or photos were found for any scene. Try different wording or extra search keywords.',
        );
  }

  const clips: ClipsOutput = [];
  for (const [i, scene] of content.scenes.entries()) {
    const m = media.get(scene.sceneId) ?? pool[i % pool.length]!;
    const ext = path.extname(m.file);
    const name = `scene-${scene.sceneId}${ext}`;
    if (m.file !== name) await copyFile(path.join(ctx.workDir, m.file), path.join(ctx.workDir, name));
    const saved = await saveAsset(ctx, path.join(ctx.workDir, name), {
      name,
      kind: m.asset.kind === 'video' ? 'CLIP' : 'IMAGE',
      mimeType: m.mimeType,
      source: 'stock',
      license: m.asset.license,
      attribution: m.asset.attribution,
      sourceUrl: m.asset.pageUrl,
      width: m.asset.width,
      height: m.asset.height,
      ...(m.asset.durationSeconds ? { durationSeconds: m.asset.durationSeconds } : {}),
    });
    clips.push({
      sceneId: scene.sceneId,
      part: 0,
      key: saved.key,
      kind: m.asset.kind,
      durationSeconds: scene.durationSeconds,
      source: 'pixabay',
      attribution: m.asset.attribution,
      license: m.asset.license,
      sourceUrl: m.asset.pageUrl,
      isDemo: false,
    });
  }
  await ctx.log('info', `Pixabay: ${client.requestsSent} API request(s) sent; other answers came from the 24-hour cache`);
  return success({
    clips,
    visuals: {
      provider: 'pixabay',
      isDemo: false,
      license: PIXABAY_LICENSE,
      credits: [...new Map(clips.map((c) => [c.sourceUrl, { attribution: c.attribution, url: c.sourceUrl }])).values()],
    },
  });
}

/**
 * Get one Pixabay file into the work dir. Files are kept in a storage cache
 * (keyed by Pixabay id and size) so the same asset is downloaded once, not per
 * run. Returns null when this candidate is unusable (gone, wrong type, too big,
 * unreadable) so the caller can try the next one; transient errors propagate
 * and the node is retried (searches then come from the cache).
 */
async function obtainPixabayMedia(
  ctx: NodeContext,
  client: PixabayClient,
  asset: StockAsset,
  sceneId: number,
): Promise<PixabaySceneMedia | null> {
  const isVideo = asset.kind === 'video';
  const urlExt = URL.canParse(asset.downloadUrl) ? path.extname(new URL(asset.downloadUrl).pathname).toLowerCase() : '';
  const ext = isVideo ? '.mp4' : ['.jpg', '.jpeg', '.png', '.webp'].includes(urlExt) ? urlExt.replace('.jpeg', '.jpg') : '.jpg';
  const mimeType = isVideo ? 'video/mp4' : ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const cacheKey = `stock-cache/pixabay/${asset.kind}-${asset.id}-${asset.width}x${asset.height}${ext}`;
  const file = `pixabay-${asset.kind}-${asset.id}${ext}`;
  const local = path.join(ctx.workDir, file);
  try {
    if (await ctx.app.storage.stat(cacheKey)) {
      await ctx.app.storage.downloadToFile(cacheKey, local);
    } else {
      await client.downloadTo(asset.downloadUrl, local, {
        kind: asset.kind,
        maxBytes: isVideo ? PIXABAY_VIDEO_MAX_BYTES : PIXABAY_IMAGE_MAX_BYTES,
      });
      await verifyMedia(local, isVideo);
      await ctx.app.storage.putFile(cacheKey, local, mimeType);
    }
    return { asset, file, mimeType };
  } catch (err) {
    const e = toStudioError(err);
    if (e.retryable || e.kind === 'cancelled') throw e;
    await rm(local, { force: true });
    await ctx.log('warn', `Scene ${sceneId}: skipped Pixabay ${asset.kind} ${asset.id} (${e.message})`);
    return null;
  }
}

/** FFprobe the download so only readable media reaches the render pipeline. */
async function verifyMedia(file: string, isVideo: boolean): Promise<void> {
  const info = await probe(file);
  if (!info.video || info.video.width < 64 || info.video.height < 64)
    throw new StudioError('validation', 'downloaded file has no usable picture');
  if (isVideo && !(info.durationSeconds > 0.5)) throw new StudioError('validation', 'downloaded video is too short or unreadable');
}

// ---------------------------------------------------------------------------
// Wikimedia Commons (free; public domain, CC0 and CC BY only)
// ---------------------------------------------------------------------------

/** Runs of the same workflow whose Commons files are avoided when an alternative exists. */
const WIKIMEDIA_RECENT_RUNS = 5;
/** New search phrases per scene (short Gemini keywords first). Phrases already searched in this run are not repeated. */
const WIKIMEDIA_QUERIES_PER_SCENE = 2;
/** Successful Commons runs of the owner scanned for reusable, already licence-checked clips. */
const WIKIMEDIA_PREVIOUS_RUNS = 30;
/** Transient download failures tolerated before downloads are given up for this attempt. */
const WIKIMEDIA_DOWNLOAD_TROUBLE_LIMIT = 3;
const WIKIMEDIA_FPS = 30;

/**
 * Overrides for tests (a private gate so the process-wide circuit breaker does not leak
 * between tests, and short backoff steps). Production code never sets these.
 */
export const wikimediaTestHooks: { gate?: WikimediaGate; backoffBaseMs?: number; cooldownMs?: number } = {};

type WikimediaMediaSource = 'wikimedia' | 'wikimedia_cache' | 'previous_run' | 'local_library';

interface WikimediaSceneMedia {
  source: WikimediaMediaSource;
  kind: 'video' | 'image';
  /** Rendered H.264 clip in the work dir (already at the frame size). */
  file: string;
  seconds: number;
  /** Attribution line (licence, author, source link, changes); goes to the YouTube description. */
  credit: string;
  license: string;
  licenseUrl: string | null;
  sourceUrl: string | null;
  motion: StillMotion | null;
  pageId: number | null;
  title: string | null;
  matched: string[];
  assetId?: string;
}

/**
 * Search phrases for one scene: short, plain phrases (CirrusSearch handles these cheaply).
 * The model's own stock keywords come first, then words from the visual prompt, then the title.
 * Phrases in `alreadySearched` (sent earlier in this run) are skipped.
 */
export function wikimediaQueries(
  scene: VideoContent['scenes'][number],
  title: string,
  suffix: string,
  alreadySearched: ReadonlySet<string> = new Set(),
): string[] {
  const extra = simplifySearchKeyword(suffix, 2);
  const withExtra = (q: string) => [q, extra].filter(Boolean).join(' ');
  const fromModel = (scene.searchKeywords ?? []).map((k) => withExtra(simplifySearchKeyword(k)));
  const promptWords = pixabayKeywords(scene.visualPrompt);
  const fromPrompt = [promptWords.slice(0, 3).join(' '), promptWords.slice(0, 2).join(' ')].map(withExtra);
  const fromTitle = withExtra(pixabayKeywords(title).slice(0, 3).join(' '));
  const seen = new Set<string>();
  return [...fromModel, ...fromPrompt, fromTitle]
    .map((q) => q.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter((q) => q.length > 1 && !alreadySearched.has(q) && !seen.has(q) && seen.add(q))
    .slice(0, WIKIMEDIA_QUERIES_PER_SCENE);
}

/** Keywords a result must match (at least one) to count as relevant. */
export function wikimediaKeywords(scene: VideoContent['scenes'][number], suffix: string): string[] {
  return [...(scene.searchKeywords ?? []), ...pixabayKeywords(scene.visualPrompt).slice(0, 6), ...pixabayKeywords(suffix)];
}

interface PreviousOutput {
  clips?: { sceneId?: unknown; key?: unknown; source?: unknown; attribution?: unknown; license?: unknown; sourceUrl?: unknown }[];
  visuals?: {
    provider?: unknown;
    selections?: {
      sceneId?: unknown;
      pageId?: unknown;
      title?: unknown;
      mediaType?: unknown;
      matched?: unknown;
      source?: unknown;
      reused?: unknown;
    }[];
    credits?: { url?: unknown; licenseUrl?: unknown }[];
  };
}

async function recentlyUsedCommonsFiles(ctx: NodeContext): Promise<Set<number>> {
  const rows = await ctx.app.prisma.nodeExecution.findMany({
    where: {
      nodeType: 'video.generate',
      status: 'SUCCESS',
      executionId: { not: ctx.executionId },
      execution: { workflowId: ctx.workflowId },
    },
    orderBy: { completedAt: 'desc' },
    take: WIKIMEDIA_RECENT_RUNS,
    select: { output: true },
  });
  const ids = new Set<number>();
  for (const r of rows) {
    const v = (r.output as PreviousOutput | null)?.visuals;
    if (v?.provider !== 'wikimedia') continue;
    for (const s of v.selections ?? []) if (typeof s.pageId === 'number') ids.add(s.pageId);
  }
  return ids;
}

/** A licence-checked Commons clip rendered by an earlier run of this owner (stored, already credited). */
interface PreviousCommonsClip {
  pageId: number;
  title: string;
  mediaType: 'video' | 'image';
  key: string;
  credit: string;
  license: string;
  licenseUrl: string | null;
  sourceUrl: string | null;
  /** Words to match scenes against (title + the keywords it matched then). */
  words: Set<string>;
}

async function previousCommonsClips(ctx: NodeContext): Promise<PreviousCommonsClip[]> {
  const rows = await ctx.app.prisma.nodeExecution.findMany({
    where: {
      nodeType: 'video.generate',
      status: 'SUCCESS',
      executionId: { not: ctx.executionId },
      execution: { workflow: { ownerId: ctx.ownerId }, isDemo: false },
    },
    orderBy: { completedAt: 'desc' },
    take: WIKIMEDIA_PREVIOUS_RUNS,
    select: { output: true },
  });
  const out = new Map<number, PreviousCommonsClip>();
  for (const r of rows) {
    const o = r.output as PreviousOutput | null;
    if (o?.visuals?.provider !== 'wikimedia') continue;
    for (const s of o.visuals.selections ?? []) {
      if (typeof s.pageId !== 'number' || s.reused === true || out.has(s.pageId)) continue;
      if (s.source !== undefined && s.source !== 'wikimedia' && s.source !== 'wikimedia_cache' && s.source !== 'previous_run') continue;
      const clip = (o.clips ?? []).find((c) => c.sceneId === s.sceneId && c.source === 'wikimedia');
      if (!clip || typeof clip.key !== 'string' || typeof clip.attribution !== 'string' || typeof clip.license !== 'string') continue;
      // Credits must stay complete: only clips whose stored attribution names the licence and the Commons page are reused.
      if (!clip.attribution.includes('via Wikimedia Commons')) continue;
      const title = typeof s.title === 'string' ? s.title : '';
      const matched = Array.isArray(s.matched) ? s.matched.filter((m): m is string => typeof m === 'string') : [];
      const sourceUrl = typeof clip.sourceUrl === 'string' ? clip.sourceUrl : null;
      const credit = (o.visuals.credits ?? []).find((c) => c.url === sourceUrl);
      out.set(s.pageId, {
        pageId: s.pageId,
        title,
        mediaType: s.mediaType === 'image' ? 'image' : 'video',
        key: clip.key,
        credit: clip.attribution,
        license: clip.license,
        licenseUrl: typeof credit?.licenseUrl === 'string' ? credit.licenseUrl : null,
        sourceUrl,
        words: new Set([...libraryTokenize(title), ...matched.flatMap((m) => libraryTokenize(m))]),
      });
    }
  }
  return [...out.values()];
}

/** Every still-valid cached Commons search answer (24 h), as files: an offline pool when Commons is busy. */
async function cachedCommonsFiles(ctx: NodeContext): Promise<CommonsFile[]> {
  const byId = new Map<number, CommonsFile>();
  for (const body of await cachedProviderResponses(ctx.app, 'wikimedia')) {
    for (const f of parseCommonsPages(body)) if (!byId.has(f.pageId)) byId.set(f.pageId, f);
  }
  return [...byId.values()];
}

async function wikimediaClips(ctx: NodeContext, cfg: VideoCfg, content: VideoContent) {
  // Real mode only (demo mode never reaches this point). Without contact details the
  // Wikimedia User-Agent policy is not met, so fail clearly instead of sending anonymous requests.
  const userAgent = wikimediaUserAgent(ctx.app.env.WIKIMEDIA_CONTACT);
  let waiting = false;
  const client = new WikimediaClient({
    userAgent,
    cache: databaseResponseCache(ctx.app, 'wikimedia'),
    maxRequests: cfg.wikimediaMaxRequests,
    signal: ctx.signal,
    ...(wikimediaTestHooks.gate ? { gate: wikimediaTestHooks.gate } : {}),
    ...(wikimediaTestHooks.backoffBaseMs !== undefined ? { backoffBaseMs: wikimediaTestHooks.backoffBaseMs } : {}),
    ...(wikimediaTestHooks.cooldownMs !== undefined ? { cooldownMs: wikimediaTestHooks.cooldownMs } : {}),
    onWait: async ({ reason, waitMs, attempt, maxRetries }) => {
      waiting = true;
      await ctx.setStatusDetail('waiting_for_provider');
      await ctx.log(
        'warn',
        `Wikimedia Commons is busy (${reason}); waiting ${Math.ceil(waitMs / 1000)} s before retry ${attempt} of ${maxRetries} (backoff with jitter, Retry-After respected)`,
      );
    },
  });
  /** Run one search; clears the "waiting" status once Commons answers again. */
  const search = async <T>(fn: () => Promise<T>): Promise<T> => {
    const r = await fn();
    if (waiting) {
      waiting = false;
      await ctx.setStatusDetail(null);
    }
    return r;
  };

  const frame = frameFor(content.aspectRatio);
  const orientation: CommonsOrientation =
    content.aspectRatio === '9:16' ? 'portrait' : content.aspectRatio === '1:1' ? 'square' : 'landscape';
  const minShortSide = cfg.resolution === '1080p' ? 1080 : 720;
  const recentlyUsed = await recentlyUsedCommonsFiles(ctx);
  const used = new Set<number>();
  const media = new Map<number, WikimediaSceneMedia>();
  const total = content.scenes.length;
  /** Every file returned by a search in this run (fresh or cached): later scenes look here before searching. */
  const runPool = new Map<number, CommonsFile>();
  const searchedVideo = new Set<string>();
  const searchedImage = new Set<string>();
  const state = { downloadTrouble: 0 };
  let capped = false;
  let unavailable: StudioError | null = null;
  await ctx.log(
    'info',
    `Wikimedia Commons: searching ${total} scene(s) for ${orientation} footage (videos first${cfg.wikimediaAllowImages ? ', animated photos as fallback' : ''}); only public domain, CC0 and CC BY are accepted${recentlyUsed.size ? `; ${recentlyUsed.size} file(s) from recent runs are avoided` : ''}`,
  );

  const rankFor = (scene: VideoContent['scenes'][number], rejected?: string[]) => ({
    keywords: wikimediaKeywords(scene, cfg.stockQuerySuffix),
    orientation,
    minShortSide,
    fallbackShortSide: Math.min(480, minShortSide),
    sceneSeconds: scene.durationSeconds,
    used,
    recentlyUsed,
    ...(rejected
      ? {
          onReject: (f: CommonsFile, reason: string) => {
            rejected.push(`"${commonsDisplayTitle(f.title).slice(0, 60)}": ${reason}`);
          },
        }
      : {}),
  });
  // Narration can run longer than the planned scene; keep headroom (Rendering cuts to the final timeline).
  const secondsFor = (scene: VideoContent['scenes'][number]) => Math.min(60, Math.round((scene.durationSeconds * 1.6 + 2) * 100) / 100);

  /** Try ranked candidates (top few) until one downloads and converts. */
  const tryChoices = async (
    choices: CommonsChoice[],
    kind: 'video' | 'image',
    scene: VideoContent['scenes'][number],
    source: WikimediaMediaSource,
  ): Promise<WikimediaSceneMedia | null> => {
    for (const choice of choices.slice(0, CANDIDATES_PER_SEARCH)) {
      if (state.downloadTrouble >= WIKIMEDIA_DOWNLOAD_TROUBLE_LIMIT) return null;
      const found = await prepareCommonsMedia(ctx, client, choice, kind, scene.sceneId, secondsFor(scene), frame, state);
      if (found) {
        if (kind === 'video' && !choice.meetsResolution)
          await ctx.log(
            'warn',
            `Scene ${scene.sceneId}: best video is ${choice.rendition.width}x${choice.rendition.height}, below ${cfg.resolution}`,
          );
        return { ...found, source };
      }
    }
    return null;
  };

  /** Candidates from files already known (this run's results or the cache), excluding files used in this run. */
  const fromPool = async (
    files: CommonsFile[],
    scene: VideoContent['scenes'][number],
    minMatched: number,
    source: WikimediaMediaSource,
  ): Promise<WikimediaSceneMedia | null> => {
    const fresh = files.filter((f) => !used.has(f.pageId));
    if (!fresh.length) return null;
    const opts = rankFor(scene);
    const videos = rankCommonsVideos(fresh, opts).filter((c) => c.matched.length >= minMatched);
    const v = await tryChoices(videos, 'video', scene, source);
    if (v || !cfg.wikimediaAllowImages) return v;
    const images = rankCommonsImages(fresh, opts).filter((c) => c.matched.length >= minMatched);
    return tryChoices(images, 'image', scene, source);
  };

  const remember = (files: CommonsFile[]) => {
    for (const f of files) if (!runPool.has(f.pageId)) runPool.set(f.pageId, f);
  };

  for (const [i, scene] of content.scenes.entries()) {
    ctx.throwIfCancelled();
    const rejected: string[] = [];
    // 1. A strong match among files this run already fetched: no new request needed.
    let found = await fromPool([...runPool.values()], scene, 2, 'wikimedia');

    // 2. New searches (at most 2 video phrases + 1 photo phrase per scene; never a phrase already searched).
    const queries = wikimediaQueries(scene, content.title, cfg.stockQuerySuffix, searchedVideo);
    if (!found && !unavailable && !capped) {
      try {
        for (const q of queries) {
          if (found || capped) break;
          searchedVideo.add(q);
          const r = await search(() => client.searchVideos(q));
          if (r.capped) {
            capped = true;
            break;
          }
          remember(r.files);
          found = await tryChoices(rankCommonsVideos(r.files, rankFor(scene, rejected)), 'video', scene, 'wikimedia');
        }
        if (!found && !capped && cfg.wikimediaAllowImages) {
          const q = wikimediaQueries(scene, content.title, cfg.stockQuerySuffix, searchedImage)[0];
          if (q) {
            await ctx.log('info', `Scene ${scene.sceneId}: no relevant, licence-compatible video found; looking for a photo to animate`);
            searchedImage.add(q);
            const r = await search(() => client.searchImages(q, frame.width >= frame.height ? 1920 : 1280));
            if (r.capped) capped = true;
            else {
              remember(r.files);
              found = await tryChoices(rankCommonsImages(r.files, rankFor(scene, rejected)), 'image', scene, 'wikimedia');
            }
          }
        }
      } catch (err) {
        if (!isWikimediaUnavailable(err)) throw err;
        unavailable = err as StudioError;
        if (waiting) {
          waiting = false;
          await ctx.setStatusDetail(null);
        }
        await ctx.log(
          'warn',
          `${unavailable.message}. No more Wikimedia searches are sent in this attempt; cached results, earlier licensed clips${cfg.wikimediaFallback === 'local_library' ? ' and your media library' : ''} are used where possible.`,
        );
      }
    }

    // 3. A weaker match among files this run already fetched.
    if (!found) found = await fromPool([...runPool.values()], scene, 1, 'wikimedia');

    if (rejected.length) {
      await ctx.log(
        'info',
        `Scene ${scene.sceneId}: skipped ${rejected.length} result(s) — ${rejected.slice(0, 4).join('; ')}${rejected.length > 4 ? '; …' : ''}`,
      );
    }
    if (found) {
      if (found.pageId !== null) used.add(found.pageId);
      media.set(scene.sceneId, found);
      await ctx.log(
        'info',
        `Scene ${scene.sceneId}: ${found.kind === 'video' ? 'video' : `photo (${found.motion})`} "${found.title}" — ${found.license}, matched ${found.matched.slice(0, 5).join(', ')} (${found.sourceUrl})`,
      );
    } else if (capped) {
      await ctx.log('warn', `Scene ${scene.sceneId}: request cap of ${cfg.wikimediaMaxRequests} Wikimedia API requests reached`);
    } else if (!unavailable) {
      await ctx.log(
        'warn',
        `Scene ${scene.sceneId}: no relevant, licence-compatible media for "${queries.join('" / "') || 'already searched phrases'}"`,
      );
    }
    await ctx.progress(((i + 1) / total) * 0.8, `Scene ${i + 1}/${total}`);
  }

  // Fallback chain for scenes still without media (Commons busy, capped or nothing relevant):
  // cached Commons results → licensed Commons clips from earlier runs → the Local Stock Media Library.
  const missing = () => content.scenes.filter((s) => !media.has(s.sceneId));
  const fallbackUsed: { sceneId: number; source: WikimediaMediaSource }[] = [];
  const useFallback = async (scene: VideoContent['scenes'][number], m: WikimediaSceneMedia) => {
    if (m.pageId !== null) used.add(m.pageId);
    media.set(scene.sceneId, m);
    fallbackUsed.push({ sceneId: scene.sceneId, source: m.source });
    await ctx.setStatusDetail('using_fallback');
  };

  if (missing().length && state.downloadTrouble < WIKIMEDIA_DOWNLOAD_TROUBLE_LIMIT) {
    const cached = (await cachedCommonsFiles(ctx)).filter((f) => !runPool.has(f.pageId));
    if (cached.length) {
      for (const scene of missing()) {
        const m = await fromPool(cached, scene, 1, 'wikimedia_cache');
        if (m) {
          await useFallback(scene, m);
          await ctx.log('info', `Scene ${scene.sceneId}: using "${m.title}" (${m.license}) from cached Wikimedia Commons search results`);
        }
      }
    }
  }

  if (missing().length) {
    const previous = await previousCommonsClips(ctx);
    for (const scene of missing()) {
      const m = await reusePreviousClip(ctx, previous, scene, cfg, frame, used, recentlyUsed, secondsFor(scene));
      if (m) {
        await useFallback(scene, m);
        await ctx.log(
          'info',
          `Scene ${scene.sceneId}: reusing the licensed Wikimedia Commons clip "${m.title}" (${m.license}) from an earlier run`,
        );
      }
    }
  }

  if (missing().length && cfg.wikimediaFallback === 'local_library') {
    for (const m of await libraryFallback(ctx, cfg, content, missing(), frame)) {
      const scene = content.scenes.find((s) => s.sceneId === m.sceneId)!;
      await useFallback(scene, m.media);
      await ctx.log('info', `Scene ${scene.sceneId}: using "${m.media.title}" from your Local Stock Media Library (fallback)`);
    }
  }

  const pool = content.scenes.map((s) => media.get(s.sceneId)).filter((m): m is WikimediaSceneMedia => Boolean(m));
  if (!pool.length) {
    const providerTrouble = unavailable !== null || state.downloadTrouble > 0;
    if (providerTrouble) {
      // Nothing usable anywhere and Commons is busy: wait (persisted, status "Waiting for provider")
      // instead of searching again right away. Earlier nodes (the Gemini script) are kept.
      const minutes = cfg.wikimediaRetryDelayMinutes;
      throw new StudioError(
        'rate_limit',
        `Wikimedia Commons is temporarily unavailable${unavailable ? '' : ' for downloads'} and no cached, earlier or library media fits this video; the next attempt waits ${minutes} min`,
        { code: 'wikimedia_deferred', retryAfterMs: minutes * 60_000 },
      );
    }
    throw capped
      ? new StudioError(
          'validation',
          `Wikimedia Commons request cap (${cfg.wikimediaMaxRequests}) reached before any footage was found. Raise "Max Wikimedia API requests per run".`,
        )
      : new StudioError(
          'not_found',
          `No relevant public-domain, CC0 or CC BY media was found on Wikimedia Commons for any scene${cfg.wikimediaAllowImages ? '' : ' (photo fallback is off)'}. Try different wording or extra search keywords.`,
        );
  }
  const stillMissing = missing().map((s) => s.sceneId);
  if (stillMissing.length)
    await ctx.log(
      'warn',
      `${stillMissing.length} of ${total} scene(s) (${stillMissing.join(', ')}) had no match and reuse footage from other scenes, so some footage repeats`,
    );
  if (fallbackUsed.length)
    await ctx.log(
      'info',
      `Fallback media used for ${fallbackUsed.length} scene(s): ${fallbackUsed.map((f) => `scene ${f.sceneId} (${FALLBACK_LABEL[f.source]})`).join(', ')}`,
    );

  const clips: ClipsOutput = [];
  for (const [i, scene] of content.scenes.entries()) {
    const m = media.get(scene.sceneId) ?? pool[i % pool.length]!;
    const name = `scene-${scene.sceneId}.mp4`;
    if (m.file !== name) await copyFile(path.join(ctx.workDir, m.file), path.join(ctx.workDir, name));
    const fromLibrary = m.source === 'local_library';
    const saved = await saveAsset(ctx, path.join(ctx.workDir, name), {
      name,
      kind: 'CLIP',
      mimeType: 'video/mp4',
      source: fromLibrary ? 'library' : 'stock',
      license: m.license,
      attribution: m.credit,
      ...(m.sourceUrl ? { sourceUrl: m.sourceUrl } : {}),
      durationSeconds: m.seconds,
      width: frame.width,
      height: frame.height,
      isDemo: false,
    });
    clips.push({
      sceneId: scene.sceneId,
      part: 0,
      key: saved.key,
      // Stills are already animated into a clip, so Rendering treats every scene as video.
      kind: 'video',
      durationSeconds: scene.durationSeconds,
      source: fromLibrary ? 'local_library' : 'wikimedia',
      attribution: m.credit,
      license: m.license,
      sourceUrl: m.sourceUrl,
      isDemo: false,
    });
  }
  for (const m of pool) await rm(path.join(ctx.workDir, m.file), { force: true }).catch(() => undefined);

  await ctx.chargeUsage({
    provider: 'wikimedia',
    operation: `search (${client.requestsSent} API request${client.requestsSent === 1 ? '' : 's'}, free)`,
    estimatedCost: 0,
  });
  await ctx.log('info', `Wikimedia Commons: ${client.requestsSent} API request(s) sent; other answers came from the 24-hour cache`);
  await ctx.progress(1, 'Clips ready');
  const credits = [...new Map(pool.map((m) => [m.sourceUrl ?? m.credit, m])).values()];
  return success({
    clips,
    visuals: {
      provider: 'wikimedia',
      isDemo: false,
      selections: content.scenes.map((s) => {
        const m = media.get(s.sceneId);
        return m
          ? {
              sceneId: s.sceneId,
              source: m.source,
              pageId: m.pageId,
              ...(m.assetId ? { assetId: m.assetId } : {}),
              title: m.title,
              mediaType: m.kind,
              license: m.license,
              matched: m.matched,
              motion: m.motion,
              reused: false,
            }
          : {
              sceneId: s.sceneId,
              source: null,
              pageId: null,
              title: null,
              mediaType: null,
              license: null,
              matched: [],
              motion: null,
              reused: true,
            };
      }),
      fallback: {
        used: fallbackUsed.length > 0,
        // Why fallback media was needed (null when none was used, even if Commons became busy late in the run).
        reason: !fallbackUsed.length ? null : unavailable ? 'wikimedia_unavailable' : capped ? 'request_cap' : 'not_found',
        /** Commons stopped answering during this run (searches paused); later scenes used files already found. */
        searchesPaused: unavailable !== null,
        scenes: fallbackUsed,
      },
      credits: credits.map((m) => ({
        attribution: m.credit,
        url: m.sourceUrl,
        license: m.license,
        licenseUrl: m.licenseUrl,
        source: m.source,
      })),
      /** Lines appended to the YouTube description by the YouTube Upload node (never truncated). */
      descriptionCredits: credits.map((m) => m.credit),
    },
  });
}

const FALLBACK_LABEL: Record<WikimediaMediaSource, string> = {
  wikimedia: 'Wikimedia Commons',
  wikimedia_cache: 'cached Commons results',
  previous_run: 'earlier licensed Commons clip',
  local_library: 'Local Stock Media Library',
};

/**
 * Reuse a licence-checked Commons clip that an earlier run of this owner already rendered at
 * this frame size (no request to Wikimedia). The stored credit line is kept as it was.
 */
async function reusePreviousClip(
  ctx: NodeContext,
  previous: PreviousCommonsClip[],
  scene: VideoContent['scenes'][number],
  cfg: VideoCfg,
  frame: { width: number; height: number },
  used: Set<number>,
  recentlyUsed: Set<number>,
  seconds: number,
): Promise<WikimediaSceneMedia | null> {
  const want = new Set(wikimediaKeywords(scene, cfg.stockQuerySuffix).flatMap((k) => libraryTokenize(k)));
  const ranked = previous
    .filter((p) => !used.has(p.pageId) && (cfg.wikimediaAllowImages || p.mediaType === 'video'))
    .map((p) => ({ p, matched: [...want].filter((w) => p.words.has(w)) }))
    .filter((x) => x.matched.length > 0)
    .sort((a, b) => b.matched.length - a.matched.length || Number(recentlyUsed.has(a.p.pageId)) - Number(recentlyUsed.has(b.p.pageId)));
  for (const { p, matched } of ranked.slice(0, 5)) {
    const asset = await ctx.app.prisma.mediaAsset.findUnique({ where: { storageKey: p.key } });
    if (!asset || asset.width !== frame.width || asset.height !== frame.height) continue;
    if (!(await ctx.app.storage.stat(p.key))) continue;
    const src = `wikimedia-prev-src-${scene.sceneId}-${p.pageId}.mp4`;
    const file = `wikimedia-prev-${scene.sceneId}-${p.pageId}.mp4`;
    try {
      await ctx.app.storage.downloadToFile(p.key, path.join(ctx.workDir, src));
      const have = asset.durationSeconds ?? 0;
      if (have + 0.05 >= seconds) {
        await copyFile(path.join(ctx.workDir, src), path.join(ctx.workDir, file));
      } else {
        // Shorter than this scene needs: loop it (the picture is unchanged, so the credit line still applies).
        await runFfmpeg(
          [
            '-stream_loop',
            '-1',
            '-i',
            src,
            '-t',
            seconds.toFixed(3),
            '-an',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '18',
            '-movflags',
            '+faststart',
            file,
          ],
          { cwd: ctx.workDir, signal: ctx.signal, timeoutMs: 10 * 60_000 },
        );
      }
    } catch (err) {
      const e = toStudioError(err);
      if (e.kind === 'cancelled') throw e;
      await ctx.log('warn', `Scene ${scene.sceneId}: could not reuse the earlier clip "${p.title}" (${e.message})`);
      continue;
    } finally {
      await rm(path.join(ctx.workDir, src), { force: true }).catch(() => undefined);
    }
    return {
      source: 'previous_run',
      kind: p.mediaType,
      file,
      seconds: Math.max(seconds, asset.durationSeconds ?? 0),
      credit: p.credit,
      license: p.license,
      licenseUrl: p.licenseUrl,
      sourceUrl: p.sourceUrl,
      motion: null,
      pageId: p.pageId,
      title: p.title,
      matched,
    };
  }
  return null;
}

/**
 * Local Stock Media Library as a fallback for the scenes Commons could not fill. Videos are
 * trimmed and fitted; photos get a smooth zoom or pan. The upload's own licence and
 * attribution are carried into the credits.
 */
async function libraryFallback(
  ctx: NodeContext,
  cfg: VideoCfg,
  content: VideoContent,
  scenes: VideoContent['scenes'],
  frame: { width: number; height: number },
): Promise<{ sceneId: number; media: WikimediaSceneMedia }[]> {
  const assets = await listLibraryAssets(ctx.app, ctx.ownerId);
  const category = cfg.libraryCategory.trim().toLowerCase();
  const eligible = eligibleItems(assets.map(toLibraryItem), { allowImages: cfg.wikimediaAllowImages, category });
  if (!eligible.length) {
    await ctx.log('info', 'Local Stock Media Library fallback: the library has no usable media, so it cannot fill the missing scenes');
    return [];
  }
  const byId = new Map(assets.map((a) => [a.id, a]));
  const picks = selectLibraryMedia(
    eligible,
    scenes.map((s) => ({ sceneId: s.sceneId, visualPrompt: s.visualPrompt, narration: s.narration, durationSeconds: s.durationSeconds })),
    {
      aspect: content.aspectRatio,
      minShortSide: cfg.resolution === '1080p' ? 1080 : 720,
      allowImages: cfg.wikimediaAllowImages,
      category,
      requireMatch: cfg.libraryRequireMatch,
      seed: ctx.executionId,
      recentlyUsed: new Set(),
      extraKeywords: [cfg.stockQuerySuffix, ...scenes.flatMap((s) => s.searchKeywords ?? [])].join(' '),
      title: content.title,
    },
  );
  const out: { sceneId: number; media: WikimediaSceneMedia }[] = [];
  for (const pick of picks) {
    ctx.throwIfCancelled();
    const scene = scenes.find((s) => s.sceneId === pick.sceneId);
    const asset = byId.get(pick.item.id);
    if (!scene || !asset || !(await ctx.app.storage.stat(asset.storageKey))) continue;
    const label = asset.title ?? asset.originalName ?? asset.id;
    const isVideo = pick.item.kind === 'video';
    const seconds = Math.min(60, Math.round((scene.durationSeconds * 1.6 + 2) * 100) / 100);
    const src = `library-fb-src-${scene.sceneId}${isVideo ? '.mp4' : path.extname(asset.storageKey) || '.jpg'}`;
    const file = `library-fb-${scene.sceneId}.mp4`;
    let motion: StillMotion | null = null;
    try {
      await ctx.app.storage.downloadToFile(asset.storageKey, path.join(ctx.workDir, src));
      if (isVideo) {
        const window = trimWindow(asset.durationSeconds ?? 0, seconds, `${ctx.executionId}:${scene.sceneId}`);
        const input = window.loops ? ['-stream_loop', '-1', '-i', src] : ['-ss', window.start.toFixed(3), '-i', src];
        await runFfmpeg(
          [
            ...input,
            '-t',
            window.duration.toFixed(3),
            '-an',
            '-vf',
            fitFilter(frame.width, frame.height, WIKIMEDIA_FPS),
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '18',
            '-movflags',
            '+faststart',
            file,
          ],
          { cwd: ctx.workDir, signal: ctx.signal, timeoutMs: 10 * 60_000 },
        );
      } else {
        motion = stillMotionFor(`${ctx.executionId}:${scene.sceneId}`);
        const frames = Math.max(2, Math.round(seconds * WIKIMEDIA_FPS));
        await runFfmpeg(
          [
            '-i',
            src,
            '-vf',
            stillMotionFilter(motion, frame.width, frame.height, WIKIMEDIA_FPS, frames),
            '-frames:v',
            String(frames),
            '-r',
            String(WIKIMEDIA_FPS),
            '-an',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '18',
            '-movflags',
            '+faststart',
            file,
          ],
          { cwd: ctx.workDir, signal: ctx.signal, timeoutMs: 10 * 60_000 },
        );
      }
    } catch (err) {
      const e = toStudioError(err);
      if (e.kind === 'cancelled') throw e;
      await ctx.log('warn', `Scene ${scene.sceneId}: library file "${label}" could not be used (${e.message})`);
      continue;
    } finally {
      await rm(path.join(ctx.workDir, src), { force: true }).catch(() => undefined);
    }
    const license = asset.license ?? 'Uploaded to the media library';
    const author = asset.attribution ?? label;
    out.push({
      sceneId: scene.sceneId,
      media: {
        source: 'local_library',
        kind: pick.item.kind,
        file,
        seconds,
        credit: `"${label}" — ${author}, ${license}${asset.sourceUrl ? `: ${asset.sourceUrl}` : ''} (from the creator's media library)`,
        license,
        licenseUrl: null,
        sourceUrl: asset.sourceUrl,
        motion,
        pageId: null,
        title: label,
        matched: pick.matchedTerms,
        assetId: asset.id,
      },
    });
  }
  return out;
}

/**
 * Download one Commons file (or reuse it from the storage cache) and turn it into an
 * H.264 clip at the frame size: videos (WebM/VP9, Ogg/Theora, MP4, MOV) are trimmed,
 * centre-cropped and scaled; photos get a smooth eased zoom or pan. Returns null when
 * the candidate is unusable, or when a download fails transiently (counted in `state`,
 * so the caller can stop downloading and fall back instead of failing the run).
 */
async function prepareCommonsMedia(
  ctx: NodeContext,
  client: WikimediaClient,
  choice: CommonsChoice,
  kind: 'video' | 'image',
  sceneId: number,
  seconds: number,
  frame: { width: number; height: number },
  state: { downloadTrouble: number },
): Promise<Omit<WikimediaSceneMedia, 'source'> | null> {
  const r = choice.rendition;
  const ext = commonsExt(r.mime, kind);
  const cacheKey = `stock-cache/wikimedia/${choice.file.pageId}-${r.key.replace(/[^A-Za-z0-9.]/g, '_')}-${r.width}x${r.height}${ext}`;
  const src = `wikimedia-src-${sceneId}-${choice.file.pageId}${ext}`;
  const out = `wikimedia-scene-${sceneId}.mp4`;
  const local = path.join(ctx.workDir, src);
  try {
    // Previously downloaded licensed files are reused from the storage cache (no request).
    if (await ctx.app.storage.stat(cacheKey)) {
      await ctx.app.storage.downloadToFile(cacheKey, local);
    } else {
      await client.downloadTo(r.url, local, {
        kind,
        maxBytes: kind === 'video' ? WIKIMEDIA_VIDEO_MAX_BYTES : WIKIMEDIA_IMAGE_MAX_BYTES,
      });
      await verifyMedia(local, kind === 'video');
      await ctx.app.storage.putFile(cacheKey, local, r.mime);
    }

    let motion: StillMotion | null = null;
    if (kind === 'video') {
      const info = await probe(local);
      const window = trimWindow(info.durationSeconds, seconds, `${ctx.executionId}:${sceneId}:${choice.file.pageId}`);
      const input = window.loops ? ['-stream_loop', '-1', '-i', src] : ['-ss', window.start.toFixed(3), '-i', src];
      await runFfmpeg(
        [
          ...input,
          '-t',
          window.duration.toFixed(3),
          '-an',
          '-vf',
          fitFilter(frame.width, frame.height, WIKIMEDIA_FPS),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-movflags',
          '+faststart',
          out,
        ],
        { cwd: ctx.workDir, signal: ctx.signal, timeoutMs: 10 * 60_000 },
      );
    } else {
      motion = stillMotionFor(`${ctx.executionId}:${sceneId}`);
      const frames = Math.max(2, Math.round(seconds * WIKIMEDIA_FPS));
      await runFfmpeg(
        [
          '-i',
          src,
          '-vf',
          stillMotionFilter(motion, frame.width, frame.height, WIKIMEDIA_FPS, frames),
          '-frames:v',
          String(frames),
          '-r',
          String(WIKIMEDIA_FPS),
          '-an',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-movflags',
          '+faststart',
          out,
        ],
        { cwd: ctx.workDir, signal: ctx.signal, timeoutMs: 10 * 60_000 },
      );
    }
    await rm(local, { force: true });
    const changes =
      kind === 'video'
        ? `modified: trimmed, cropped and scaled to ${frame.width}x${frame.height}, audio removed`
        : `modified: cropped, scaled to ${frame.width}x${frame.height} and animated (${motion})`;
    const unique = `wikimedia-${sceneId}-${choice.file.pageId}.mp4`;
    await copyFile(path.join(ctx.workDir, out), path.join(ctx.workDir, unique));
    await rm(path.join(ctx.workDir, out), { force: true });
    return {
      kind,
      file: unique,
      seconds,
      credit: commonsCreditLine(choice.file, choice.license, changes),
      license: choice.license.name,
      licenseUrl: choice.license.url,
      sourceUrl: choice.file.descriptionUrl,
      motion,
      pageId: choice.file.pageId,
      title: commonsDisplayTitle(choice.file.title),
      matched: choice.matched,
    };
  } catch (err) {
    const e = toStudioError(err);
    await rm(local, { force: true }).catch(() => undefined);
    if (e.kind === 'cancelled') throw e;
    if (e.retryable) {
      // Media server busy or connection trouble: skip this file; after a few, stop downloading
      // (fallback media or a delayed retry follows) instead of failing the whole run.
      state.downloadTrouble++;
      await ctx.log('warn', `Scene ${sceneId}: download of "${commonsDisplayTitle(choice.file.title)}" failed temporarily (${e.message})`);
      return null;
    }
    await ctx.log('warn', `Scene ${sceneId}: skipped Wikimedia ${kind} "${commonsDisplayTitle(choice.file.title)}" (${e.message})`);
    return null;
  }
}

function commonsExt(mime: string, kind: 'video' | 'image'): string {
  const map: Record<string, string> = {
    'video/webm': '.webm',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/ogg': '.ogv',
    'application/ogg': '.ogv',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
  };
  return map[mime] ?? (kind === 'video' ? '.webm' : '.jpg');
}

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
