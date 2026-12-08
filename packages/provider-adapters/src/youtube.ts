import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { StudioError } from '@studio/shared';
import { ensureOk, fetchJson, providerFetch } from './http.js';

/**
 * Google OAuth 2.0 (authorization code + PKCE) and YouTube Data API v3 client.
 * Implemented directly against the documented REST endpoints:
 *  - https://developers.google.com/identity/protocols/oauth2/web-server
 *  - https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
 */

/** Least-privilege scopes: upload videos/thumbnails + read own channel & uploads (for confirmation and reconciliation). */
export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
] as const;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/youtube/v3';

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function createOAuthState(): string {
  return b64url(randomBytes(32));
}

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function buildAuthUrl(cfg: OAuthClientConfig, state: string, codeChallenge: string): string {
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: YOUTUBE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${AUTH_URL}?${params.toString()}`;
}

export interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  token_type: string;
}

export async function exchangeCode(cfg: OAuthClientConfig, code: string, codeVerifier: string): Promise<TokenResponse> {
  return fetchJson<TokenResponse>(TOKEN_URL, {
    provider: 'Google OAuth',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }).toString(),
    timeoutMs: 20_000,
  });
}

export async function refreshAccessToken(cfg: Omit<OAuthClientConfig, 'redirectUri'>, refreshToken: string): Promise<TokenResponse> {
  try {
    return await fetchJson<TokenResponse>(TOKEN_URL, {
      provider: 'Google OAuth',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
      timeoutMs: 20_000,
    });
  } catch (err) {
    if (err instanceof StudioError && (err.kind === 'auth' || err.httpStatus === 400)) {
      throw new StudioError('auth', 'YouTube authorisation expired or was revoked — reconnect the YouTube account', {
        cause: err,
        code: 'REAUTH_REQUIRED',
      });
    }
    throw err;
  }
}

export async function revokeToken(token: string): Promise<void> {
  const res = await providerFetch(REVOKE_URL, {
    provider: 'Google OAuth',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
    timeoutMs: 15_000,
  });
  // 400 = token already invalid; treat as revoked.
  await ensureOk(res, 'Google OAuth', [400]);
}

export interface ChannelInfo {
  id: string;
  title: string;
  customUrl?: string;
  thumbnailUrl?: string;
  uploadsPlaylistId?: string;
}

export interface UploadMetadata {
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  defaultLanguage?: string;
  privacyStatus: 'private' | 'unlisted' | 'public';
  publishAt?: string | null;
  selfDeclaredMadeForKids: boolean;
  containsSyntheticMedia: boolean;
}

export interface VideoResource {
  id: string;
  snippet?: { title?: string; channelId?: string; publishedAt?: string };
  status?: { uploadStatus?: string; privacyStatus?: string; failureReason?: string; rejectionReason?: string };
  processingDetails?: { processingStatus?: string };
}

export type UploadStatusResult =
  | { state: 'complete'; video: VideoResource }
  | { state: 'incomplete'; nextByte: number }
  | { state: 'expired' };

export class YouTubeClient {
  constructor(private readonly getAccessToken: () => Promise<string>) {}

  private async auth(): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await this.getAccessToken()}` };
  }

  async getMyChannels(): Promise<ChannelInfo[]> {
    const body = await fetchJson<{
      items?: {
        id: string;
        snippet: { title: string; customUrl?: string; thumbnails?: { default?: { url: string } } };
        contentDetails?: { relatedPlaylists?: { uploads?: string } };
      }[];
    }>(`${API}/channels?part=snippet,contentDetails&mine=true`, { provider: 'YouTube', headers: await this.auth(), timeoutMs: 20_000 });
    return (body.items ?? []).map((c) => ({
      id: c.id,
      title: c.snippet.title,
      ...(c.snippet.customUrl ? { customUrl: c.snippet.customUrl } : {}),
      ...(c.snippet.thumbnails?.default?.url ? { thumbnailUrl: c.snippet.thumbnails.default.url } : {}),
      ...(c.contentDetails?.relatedPlaylists?.uploads ? { uploadsPlaylistId: c.contentDetails.relatedPlaylists.uploads } : {}),
    }));
  }

  /** Step 1 of a resumable upload: create a session and return its URI. */
  async initiateUpload(meta: UploadMetadata, sizeBytes: number, mimeType = 'video/mp4'): Promise<string> {
    const body = {
      snippet: {
        title: meta.title,
        description: meta.description,
        tags: meta.tags,
        categoryId: meta.categoryId,
        ...(meta.defaultLanguage ? { defaultLanguage: meta.defaultLanguage, defaultAudioLanguage: meta.defaultLanguage } : {}),
      },
      status: {
        privacyStatus: meta.publishAt ? 'private' : meta.privacyStatus,
        ...(meta.publishAt ? { publishAt: meta.publishAt } : {}),
        selfDeclaredMadeForKids: meta.selfDeclaredMadeForKids,
        containsSyntheticMedia: meta.containsSyntheticMedia,
      },
    };
    const res = await providerFetch(`${UPLOAD_API}/videos?uploadType=resumable&part=snippet,status`, {
      provider: 'YouTube',
      method: 'POST',
      headers: {
        ...(await this.auth()),
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(sizeBytes),
        'X-Upload-Content-Type': mimeType,
      },
      body: JSON.stringify(body),
      timeoutMs: 30_000,
    });
    await ensureOk(res, 'YouTube');
    const location = res.headers.get('location');
    if (!location) throw new StudioError('provider', 'YouTube: resumable session URI missing from response');
    return location;
  }

  /** Ask the upload server how much of the file it has (used to resume and to reconcile lost responses). */
  async queryUploadStatus(sessionUri: string, totalBytes: number): Promise<UploadStatusResult> {
    const res = await providerFetch(sessionUri, {
      provider: 'YouTube',
      method: 'PUT',
      headers: { ...(await this.auth()), 'Content-Length': '0', 'Content-Range': `bytes */${totalBytes}` },
      timeoutMs: 30_000,
    });
    if (res.status === 200 || res.status === 201) return { state: 'complete', video: (await res.json()) as VideoResource };
    if (res.status === 308) return { state: 'incomplete', nextByte: nextByteFromRange(res.headers.get('range')) };
    if (res.status === 404 || res.status === 410) return { state: 'expired' };
    await ensureOk(res, 'YouTube');
    throw new StudioError('provider', `YouTube: unexpected status ${res.status} while querying upload`);
  }

  /**
   * Upload the file from `startByte` in chunks (multiples of 256 KiB). Returns
   * the created video resource. Network failures surface as `network` errors;
   * callers must query the session before trying again.
   */
  async uploadFile(
    sessionUri: string,
    filePath: string,
    totalBytes: number,
    startByte: number,
    opts: { chunkSize?: number; onProgress?: (uploaded: number) => void; signal?: AbortSignal } = {},
  ): Promise<VideoResource> {
    const chunkSize = opts.chunkSize ?? 8 * 1024 * 1024;
    if (chunkSize % (256 * 1024) !== 0) throw new Error('Chunk size must be a multiple of 256 KiB');
    let offset = startByte;
    while (offset < totalBytes) {
      if (opts.signal?.aborted) throw new StudioError('cancelled', 'Upload cancelled');
      const end = Math.min(offset + chunkSize, totalBytes) - 1;
      const chunk = await readRange(filePath, offset, end);
      const res = await providerFetch(sessionUri, {
        provider: 'YouTube',
        method: 'PUT',
        headers: {
          ...(await this.auth()),
          'Content-Length': String(chunk.length),
          'Content-Range': `bytes ${offset}-${end}/${totalBytes}`,
          'Content-Type': 'video/mp4',
        },
        body: new Uint8Array(chunk),
        timeoutMs: 300_000,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (res.status === 200 || res.status === 201) {
        opts.onProgress?.(totalBytes);
        return (await res.json()) as VideoResource;
      }
      if (res.status === 308) {
        offset = nextByteFromRange(res.headers.get('range'));
        opts.onProgress?.(offset);
        continue;
      }
      await ensureOk(res, 'YouTube');
      throw new StudioError('provider', `YouTube: unexpected status ${res.status} during upload`);
    }
    // Everything was already uploaded; ask the server for the final resource.
    const status = await this.queryUploadStatus(sessionUri, totalBytes);
    if (status.state === 'complete') return status.video;
    throw new StudioError('uncertain', 'YouTube: all bytes sent but upload is not complete');
  }

  async setThumbnail(videoId: string, image: Buffer, mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg'): Promise<void> {
    if (image.length > 2 * 1024 * 1024) throw new StudioError('validation', 'YouTube: thumbnails must be 2 MB or smaller');
    const res = await providerFetch(`${UPLOAD_API}/thumbnails/set?videoId=${encodeURIComponent(videoId)}`, {
      provider: 'YouTube',
      method: 'POST',
      headers: { ...(await this.auth()), 'Content-Type': mimeType, 'Content-Length': String(image.length) },
      body: new Uint8Array(image),
      timeoutMs: 60_000,
    });
    await ensureOk(res, 'YouTube');
  }

  async getVideo(videoId: string): Promise<VideoResource | null> {
    const body = await fetchJson<{ items?: VideoResource[] }>(
      `${API}/videos?part=status,processingDetails,snippet&id=${encodeURIComponent(videoId)}`,
      { provider: 'YouTube', headers: await this.auth(), timeoutMs: 20_000 },
    );
    return body.items?.[0] ?? null;
  }

  /**
   * Reconciliation helper: look for a recent upload with the given title that
   * was published after `since`. Used when an upload's outcome is uncertain and
   * its session can no longer be queried.
   */
  async findRecentUpload(uploadsPlaylistId: string, title: string, since: Date): Promise<string | null> {
    const body = await fetchJson<{
      items?: { snippet: { title: string; publishedAt: string; resourceId: { videoId: string } } }[];
    }>(`${API}/playlistItems?part=snippet&maxResults=25&playlistId=${encodeURIComponent(uploadsPlaylistId)}`, {
      provider: 'YouTube',
      headers: await this.auth(),
      timeoutMs: 20_000,
    });
    const match = (body.items ?? []).find(
      (i) => i.snippet.title === title && new Date(i.snippet.publishedAt).getTime() >= since.getTime() - 60_000,
    );
    return match?.snippet.resourceId.videoId ?? null;
  }
}

export function nextByteFromRange(range: string | null): number {
  // Range header looks like "bytes=0-524287"; absent means nothing received yet.
  if (!range) return 0;
  const m = /bytes=\d+-(\d+)/.exec(range);
  return m?.[1] ? Number(m[1]) + 1 : 0;
}

async function readRange(filePath: string, start: number, end: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of createReadStream(filePath, { start, end })) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

export function youtubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}
