import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { PublicationStatus, YouTubeUpload } from '@prisma/client';
import { type UploadMetadata, type VideoResource, YouTubeClient, youtubeWatchUrl } from '@studio/provider-adapters';
import { type LogLevel, StudioError, toStudioError } from '@studio/shared';
import type { AppContext } from '../context.js';
import { youtubeAccessToken } from './credentials.js';

/**
 * YouTube upload with duplicate prevention:
 *  - exactly one YouTubeUpload row per generated video (unique constraint);
 *  - an UPLOADED row is never uploaded again;
 *  - the encrypted resumable session URI is persisted *before* sending bytes,
 *    so a lost response is reconciled by querying the session instead of
 *    starting a second upload;
 *  - if the session expired and the outcome is unknown, the channel's recent
 *    uploads are searched; if still unknown the upload is marked UNCERTAIN and
 *    requires an explicit admin decision.
 */

export type DemoFailureMode = 'none' | 'network_error' | 'response_lost' | 'quota_exceeded';

export interface UploadRequest {
  generatedVideoId: string;
  executionId: string;
  videoKey: string;
  thumbnailKey: string | null;
  credentialId: string | null;
  isDemo: boolean;
  metadata: UploadMetadata;
  uploadThumbnail: boolean;
  demoFailureMode: DemoFailureMode;
  workDir: string;
  signal?: AbortSignal;
  log: (level: LogLevel, message: string) => Promise<void>;
  progress: (fraction: number, message?: string) => Promise<void>;
}

export interface UploadOutcome {
  uploadId: string;
  videoId: string;
  url: string | null;
  channelId: string | null;
  privacyStatus: string;
  uploadStatus: 'UPLOADED';
  publicationStatus: PublicationStatus;
  processingStatus: string | null;
  thumbnailStatus: string | null;
  simulated: boolean;
  reusedExistingUpload: boolean;
}

/** Simulated session state for demo mode (stored encrypted like a real session URI). */
interface DemoSession {
  simulated: true;
  serverComplete: boolean;
  videoId: string;
  bytesReceived: number;
}

function publicationFor(privacy: string | undefined, publishAt: string | null | undefined): PublicationStatus {
  if (publishAt && privacy === 'private') return 'SCHEDULED';
  if (privacy === 'public') return 'PUBLIC';
  if (privacy === 'unlisted') return 'UNLISTED';
  return 'PRIVATE';
}

function outcomeFrom(row: YouTubeUpload, reused: boolean): UploadOutcome {
  return {
    uploadId: row.id,
    videoId: row.youtubeVideoId!,
    url: row.youtubeUrl,
    channelId: row.channelId,
    privacyStatus: row.privacyStatus,
    uploadStatus: 'UPLOADED',
    publicationStatus: row.publicationStatus,
    processingStatus: row.processingStatus,
    thumbnailStatus: row.thumbnailStatus,
    simulated: row.isSimulated,
    reusedExistingUpload: reused,
  };
}

export async function uploadToYouTube(app: AppContext, req: UploadRequest): Promise<UploadOutcome> {
  const { prisma } = app;
  const stat = await app.storage.stat(req.videoKey);
  if (!stat) throw new StudioError('not_found', 'Rendered video file is missing from storage');

  const row = await prisma.youTubeUpload.upsert({
    where: { generatedVideoId: req.generatedVideoId },
    create: {
      executionId: req.executionId,
      generatedVideoId: req.generatedVideoId,
      credentialId: req.credentialId,
      privacyStatus: req.metadata.privacyStatus,
      totalBytes: BigInt(stat.size),
      requestedTitle: req.metadata.title,
      isSimulated: req.isDemo,
    },
    update: { attempts: { increment: 1 } },
  });

  if (row.uploadStatus === 'UPLOADED' && row.youtubeVideoId) {
    await req.log('info', `Video already uploaded (${row.isSimulated ? 'simulated ' : ''}${row.youtubeVideoId}) — not uploading again`);
    return outcomeFrom(row, true);
  }
  if (row.isSimulated !== req.isDemo) {
    throw new StudioError(
      'conflict',
      row.isSimulated
        ? 'This video has a simulated (demo) upload record. Use "Publish" from the video library after switching to real mode to upload it for real.'
        : 'This video has a real upload record; it cannot be simulated in demo mode.',
    );
  }

  return req.isDemo ? simulateUpload(app, req, row) : realUpload(app, req, row);
}

// ---------------------------------------------------------------------------
// Real upload
// ---------------------------------------------------------------------------

async function realUpload(app: AppContext, req: UploadRequest, initial: YouTubeUpload): Promise<UploadOutcome> {
  const { prisma, encryptor } = app;
  if (!req.credentialId) throw new StudioError('auth', 'Select a connected YouTube account on the YouTube Upload node');
  const cred = await prisma.credential.findUnique({ where: { id: req.credentialId } });
  if (!cred || cred.provider !== 'youtube') throw new StudioError('auth', 'YouTube credential not found — reconnect the account');
  const meta = (cred.metadata ?? {}) as { channelId?: string; uploadsPlaylistId?: string };
  const client = new YouTubeClient(() => youtubeAccessToken(app, cred.id));
  const total = Number(initial.totalBytes);
  let row = initial;
  const aad = `upload:${row.id}`;

  const complete = async (video: VideoResource, how: string): Promise<UploadOutcome> => {
    const privacy = video.status?.privacyStatus ?? req.metadata.privacyStatus;
    if (video.status?.privacyStatus && video.status.privacyStatus !== req.metadata.privacyStatus && !req.metadata.publishAt) {
      await req.log(
        'warn',
        `YouTube set privacy to "${video.status.privacyStatus}" (requested "${req.metadata.privacyStatus}"). Unverified API projects are restricted to private uploads.`,
      );
    }
    row = await prisma.youTubeUpload.update({
      where: { id: row.id },
      data: {
        uploadStatus: 'UPLOADED',
        youtubeVideoId: video.id,
        youtubeUrl: youtubeWatchUrl(video.id),
        channelId: video.snippet?.channelId ?? meta.channelId ?? null,
        privacyStatus: privacy,
        publicationStatus: publicationFor(privacy, req.metadata.publishAt),
        processingStatus: video.processingDetails?.processingStatus ?? video.status?.uploadStatus ?? null,
        bytesUploaded: BigInt(total),
        uploadedAt: new Date(),
        uploadSession: null,
        errorMessage: null,
      },
    });
    await req.log('info', `Uploaded to YouTube as ${video.id} (${how})`);
    await req.progress(0.9, 'Uploaded');
    await finishExtras(app, req, client, row);
    row = await prisma.youTubeUpload.findUniqueOrThrow({ where: { id: row.id } });
    return outcomeFrom(row, how !== 'uploaded');
  };

  // 1. Resume / reconcile an existing session: always ask YouTube what it already has before sending anything.
  if (row.uploadSession) {
    const session = encryptor.decrypt(row.uploadSession, aad);
    const status = await client.queryUploadStatus(session, total, req.signal);
    if (status.state === 'complete') return complete(status.video, 'reconciled: previous upload had completed');
    if (status.state === 'incomplete') {
      await req.log('info', `Resuming upload at byte ${status.nextByte} of ${total}`);
      return sendBytes(app, req, client, row, session, status.nextByte, complete);
    }
    // Session expired.
    if (row.uploadStatus === 'SESSION_CREATED' && row.bytesUploaded === 0n) {
      await req.log('info', 'Previous upload session expired before any bytes were sent — starting a new session');
    } else {
      if (meta.uploadsPlaylistId && row.sessionCreatedAt) {
        const found = await client.findRecentUpload(meta.uploadsPlaylistId, row.requestedTitle ?? req.metadata.title, row.sessionCreatedAt);
        if (found) {
          const v = await client.getVideo(found);
          if (v) return complete(v, 'reconciled from channel uploads');
        }
      }
      await prisma.youTubeUpload.update({
        where: { id: row.id },
        data: { uploadStatus: 'UNCERTAIN', errorMessage: 'Upload session expired and the outcome could not be verified' },
      });
      throw new StudioError(
        'uncertain',
        'Upload outcome is uncertain: the session expired and no matching video was found. Check YouTube Studio, then use "Reset upload" in the video library to allow a new upload.',
      );
    }
  } else if (row.uploadStatus === 'UNCERTAIN') {
    throw new StudioError('uncertain', 'Upload outcome is uncertain. Verify in YouTube Studio and reset the upload before retrying.');
  }

  // 2. New session. Persist the encrypted URI before sending any bytes.
  if (req.signal?.aborted) throw new StudioError('cancelled', 'Upload cancelled');
  const session = await client.initiateUpload(req.metadata, total, 'video/mp4', req.signal);
  row = await prisma.youTubeUpload.update({
    where: { id: row.id },
    data: {
      uploadSession: encryptor.encrypt(session, aad),
      sessionCreatedAt: new Date(),
      uploadStatus: 'SESSION_CREATED',
      bytesUploaded: 0n,
      requestedTitle: req.metadata.title,
      privacyStatus: req.metadata.privacyStatus,
      channelId: meta.channelId ?? null,
      credentialId: cred.id,
    },
  });
  await req.log('info', `Resumable upload session created (${(total / 1_048_576).toFixed(1)} MB)`);
  return sendBytes(app, req, client, row, session, 0, complete);
}

async function sendBytes(
  app: AppContext,
  req: UploadRequest,
  client: YouTubeClient,
  row: YouTubeUpload,
  session: string,
  startByte: number,
  complete: (v: VideoResource, how: string) => Promise<UploadOutcome>,
): Promise<UploadOutcome> {
  const total = Number(row.totalBytes);
  const local = path.join(req.workDir, 'upload.mp4');
  await app.storage.downloadToFile(req.videoKey, local);
  await app.prisma.youTubeUpload.update({ where: { id: row.id }, data: { uploadStatus: 'UPLOADING' } });
  let lastSaved = 0;
  try {
    const video = await client.uploadFile(session, local, total, startByte, {
      ...(req.signal ? { signal: req.signal } : {}),
      onProgress: (uploaded) => {
        void req.progress((uploaded / total) * 0.85, `Uploading ${Math.round((uploaded / total) * 100)}%`);
        if (uploaded - lastSaved > 16 * 1024 * 1024 || uploaded === total) {
          lastSaved = uploaded;
          void app.prisma.youTubeUpload.update({ where: { id: row.id }, data: { bytesUploaded: BigInt(uploaded) } }).catch(() => undefined);
        }
      },
    });
    return complete(video, 'uploaded');
  } catch (err) {
    const e = toStudioError(err);
    if (e.kind === 'cancelled') {
      // The in-flight request was aborted. Some bytes may already be on YouTube's side, so the outcome is not
      // "failed": keep the session and let any retry reconcile with it first.
      await app.prisma.youTubeUpload
        .update({
          where: { id: row.id },
          data: {
            uploadStatus: 'UNCERTAIN',
            errorMessage: 'Upload cancelled. A retry checks the saved YouTube session before sending anything.',
          },
        })
        .catch(() => undefined);
      throw e;
    }
    if (e.kind === 'network' || e.kind === 'timeout' || e.kind === 'provider') {
      // The response may have been lost after the server received everything: ask the session.
      try {
        const status = await client.queryUploadStatus(session, total);
        if (status.state === 'complete') return complete(status.video, 'reconciled after lost response');
        if (status.state === 'incomplete') {
          await app.prisma.youTubeUpload.update({
            where: { id: row.id },
            data: { bytesUploaded: BigInt(status.nextByte), errorMessage: e.message },
          });
        }
      } catch {
        await app.prisma.youTubeUpload.update({
          where: { id: row.id },
          data: { uploadStatus: 'UNCERTAIN', errorMessage: `${e.message} (status check failed; will reconcile on retry)` },
        });
      }
      // Retryable: the next attempt resumes the same session instead of re-uploading.
      throw e;
    }
    await app.prisma.youTubeUpload.update({ where: { id: row.id }, data: { uploadStatus: 'FAILED', errorMessage: e.message } });
    throw e;
  }
}

async function finishExtras(app: AppContext, req: UploadRequest, client: YouTubeClient, row: YouTubeUpload): Promise<void> {
  if (req.uploadThumbnail && req.thumbnailKey && row.youtubeVideoId) {
    try {
      const local = path.join(req.workDir, 'thumbnail.jpg');
      await app.storage.downloadToFile(req.thumbnailKey, local);
      const { readFile } = await import('node:fs/promises');
      await client.setThumbnail(row.youtubeVideoId, await readFile(local), 'image/jpeg');
      await app.prisma.youTubeUpload.update({ where: { id: row.id }, data: { thumbnailStatus: 'set' } });
      await req.log('info', 'Custom thumbnail set');
    } catch (err) {
      // Custom thumbnails require a verified channel — not fatal for the upload.
      const msg = toStudioError(err).message;
      await app.prisma.youTubeUpload.update({ where: { id: row.id }, data: { thumbnailStatus: `failed: ${msg.slice(0, 200)}` } });
      await req.log('warn', `Thumbnail not applied: ${msg}`);
    }
  }
  if (row.youtubeVideoId) {
    try {
      const v = await client.getVideo(row.youtubeVideoId);
      const processing = v?.processingDetails?.processingStatus ?? v?.status?.uploadStatus ?? null;
      if (v?.status?.uploadStatus === 'rejected' || v?.status?.uploadStatus === 'failed') {
        await req.log(
          'error',
          `YouTube processing problem: ${v.status.rejectionReason ?? v.status.failureReason ?? v.status.uploadStatus}`,
        );
      }
      await app.prisma.youTubeUpload.update({ where: { id: row.id }, data: { processingStatus: processing } });
    } catch {
      /* processing status is informational */
    }
  }
}

// ---------------------------------------------------------------------------
// Demo simulation (same state machine, no network)
// ---------------------------------------------------------------------------

async function simulateUpload(app: AppContext, req: UploadRequest, row: YouTubeUpload): Promise<UploadOutcome> {
  const { prisma, encryptor } = app;
  const aad = `upload:${row.id}`;
  const total = Number(row.totalBytes);
  const save = async (s: DemoSession, data: Partial<YouTubeUpload>) => {
    row = await prisma.youTubeUpload.update({
      where: { id: row.id },
      data: { ...data, uploadSession: encryptor.encrypt(JSON.stringify(s), aad) } as never,
    });
  };
  const finish = async (s: DemoSession, how: string): Promise<UploadOutcome> => {
    row = await prisma.youTubeUpload.update({
      where: { id: row.id },
      data: {
        uploadStatus: 'UPLOADED',
        youtubeVideoId: s.videoId,
        youtubeUrl: null, // simulated uploads never get a real-looking URL
        publicationStatus: 'SIMULATED',
        processingStatus: 'simulated',
        thumbnailStatus: req.uploadThumbnail && req.thumbnailKey ? 'simulated' : null,
        bytesUploaded: BigInt(total),
        uploadedAt: new Date(),
        uploadSession: null,
        errorMessage: null,
      },
    });
    await req.log('info', `SIMULATED upload complete (${how}). Demo id ${s.videoId} — nothing was sent to YouTube.`);
    return outcomeFrom(row, how !== 'uploaded');
  };

  if (req.demoFailureMode === 'quota_exceeded') {
    await prisma.youTubeUpload.update({ where: { id: row.id }, data: { uploadStatus: 'FAILED', errorMessage: 'Simulated quotaExceeded' } });
    throw new StudioError('quota', 'YouTube (simulated): HTTP 403 quotaExceeded — daily quota exhausted');
  }

  let s: DemoSession | null = row.uploadSession ? (JSON.parse(encryptor.decrypt(row.uploadSession, aad)) as DemoSession) : null;
  if (s) {
    if (s.serverComplete) return finish(s, 'reconciled: simulated server had already received the file');
    await req.log('info', `Resuming simulated upload at byte ${s.bytesReceived}`);
  } else {
    s = { simulated: true, serverComplete: false, videoId: `demo_${randomBytes(6).toString('hex')}`, bytesReceived: 0 };
    await save(s, { uploadStatus: 'SESSION_CREATED', sessionCreatedAt: new Date(), requestedTitle: req.metadata.title });
    await req.log('info', 'Simulated resumable session created');
  }
  await prisma.youTubeUpload.update({ where: { id: row.id }, data: { uploadStatus: 'UPLOADING' } });
  const firstAttempt = row.attempts === 0;
  for (let p = Math.floor((s.bytesReceived / total) * 4); p < 4; p++) {
    if (req.signal?.aborted) {
      await save(s, { uploadStatus: 'UNCERTAIN', errorMessage: 'Upload cancelled (simulated). A retry resumes the saved session.' });
      throw new StudioError('cancelled', 'Upload cancelled');
    }
    await new Promise((r) => setTimeout(r, 250));
    s.bytesReceived = Math.round(((p + 1) / 4) * total);
    if (firstAttempt && req.demoFailureMode === 'network_error' && p === 1) {
      await save(s, { bytesUploaded: BigInt(s.bytesReceived), errorMessage: 'Simulated connection reset' });
      throw new StudioError('network', 'YouTube (simulated): connection reset during upload');
    }
    await req.progress((s.bytesReceived / total) * 0.9, `Uploading ${Math.round((s.bytesReceived / total) * 100)}% (simulated)`);
  }
  if (firstAttempt && req.demoFailureMode === 'response_lost') {
    s.serverComplete = true;
    await save(s, { uploadStatus: 'UNCERTAIN', bytesUploaded: BigInt(total), errorMessage: 'Simulated lost response after final chunk' });
    throw new StudioError(
      'network',
      'YouTube (simulated): response lost after the final chunk — outcome uncertain, will reconcile on retry',
    );
  }
  s.serverComplete = true;
  return finish(s, 'uploaded');
}
