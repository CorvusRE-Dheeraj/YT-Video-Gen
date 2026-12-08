import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { AppContext } from '../context.js';
import type { ExecutionRuntime } from '../engine/runtime.js';
import { sanitiseMetadata } from '../engine/handlers/publish.js';
import { logger } from '../lib/logger.js';
import { getMode } from './system-config.js';
import { uploadToYouTube } from './youtube-upload.js';

/**
 * Publish a generated video outside a workflow run (e.g. after approval in the
 * media library, or a video produced by a workflow without an upload node).
 * Runs on the upload queue; logs are attached to the video's execution.
 */
export async function runManualPublish(
  app: AppContext,
  runtime: ExecutionRuntime,
  p: { videoId: string; userId: string; credentialId: string | null; privacyStatus: 'private' | 'unlisted' | 'public' },
): Promise<void> {
  const video = await app.prisma.generatedVideo.findUnique({ where: { id: p.videoId } });
  if (!video) return;
  const mode = await getMode(app);
  const workDir = path.join(app.workDir, 'publish', video.id);
  await mkdir(workDir, { recursive: true });
  const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string) =>
    runtime.log(video.executionId, null, level, `[manual publish] ${message}`);
  try {
    const meta = sanitiseMetadata(video.title, video.description, video.tags);
    await uploadToYouTube(app, {
      generatedVideoId: video.id,
      executionId: video.executionId,
      videoKey: video.videoPath,
      thumbnailKey: video.thumbnailPath,
      credentialId: p.credentialId,
      isDemo: mode.demoMode,
      metadata: {
        ...meta,
        categoryId: '27',
        privacyStatus: p.privacyStatus,
        publishAt: null,
        selfDeclaredMadeForKids: false,
        containsSyntheticMedia: true,
      },
      uploadThumbnail: true,
      demoFailureMode: 'none',
      workDir,
      log,
      progress: async () => undefined,
    });
  } catch (err) {
    logger.warn({ err, videoId: video.id }, 'manual publish failed');
    await log('error', (err as Error).message);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
