import { GoogleGenAI } from '@google/genai';
import { StudioError } from '@studio/shared';
import { ensureOk, fromSdkError, providerFetch } from './http.js';

/**
 * Google video generation through the Gemini Interactions API.
 *
 * Verified against the official docs on 2026-12-07: Veo 3.1 preview models were
 * shut down on 2026-10-22; the current model is `gemini-omni-1.2-flash`, called
 * with `interactions.create({ model, input, response_format: { type: 'video', ... } })`.
 * Supported durations are 3–15 seconds per request, aspect ratios 16:9 / 9:16,
 * resolutions 360p/720p/1080p/4k. Longer scenes are split into several clips by
 * the caller. Requests run with `background: true` so we get an id immediately,
 * store it, and poll — which lets a restarted worker resume instead of resubmitting.
 */

export interface VideoClipRequest {
  model: string;
  prompt: string;
  durationSeconds: number;
  aspectRatio: '16:9' | '9:16';
  resolution: '720p' | '1080p';
}

export type ClipPollResult =
  | { state: 'pending' }
  | { state: 'succeeded'; data?: Buffer; uri?: string; mimeType: string }
  | { state: 'failed'; error: string };

export const GOOGLE_VIDEO_LIMITS = { minSeconds: 3, maxSeconds: 15 } as const;

export class GoogleVideoProvider {
  private readonly client: GoogleGenAI;

  constructor(private readonly apiKey: string) {
    if (!apiKey) throw new StudioError('auth', 'Google video: API key is missing');
    this.client = new GoogleGenAI({ apiKey });
  }

  /** Submit a clip request; returns the interaction id to persist. */
  async submit(req: VideoClipRequest): Promise<string> {
    const seconds = Math.min(GOOGLE_VIDEO_LIMITS.maxSeconds, Math.max(GOOGLE_VIDEO_LIMITS.minSeconds, Math.round(req.durationSeconds)));
    try {
      const interaction = await this.client.interactions.create({
        model: req.model,
        input: req.prompt,
        background: true,
        response_format: {
          type: 'video',
          aspect_ratio: req.aspectRatio,
          duration: `${seconds}s`,
          resolution: req.resolution,
          delivery: 'inline',
        },
      });
      if (!interaction.id) throw new StudioError('provider', 'Google video: no interaction id returned');
      return interaction.id;
    } catch (err) {
      throw fromSdkError(err, 'Google video');
    }
  }

  async poll(id: string): Promise<ClipPollResult> {
    let interaction;
    try {
      interaction = await this.client.interactions.get(id);
    } catch (err) {
      throw fromSdkError(err, 'Google video');
    }
    const status = interaction.status;
    if (status === 'completed') {
      const video = interaction.output_video;
      if (!video) return { state: 'failed', error: 'Interaction completed without video output' };
      const mimeType = video.mime_type ?? 'video/mp4';
      if (video.data) return { state: 'succeeded', data: Buffer.from(video.data, 'base64'), mimeType };
      if (video.uri) return { state: 'succeeded', uri: video.uri, mimeType };
      return { state: 'failed', error: 'Video output had neither inline data nor a URI' };
    }
    if (status === 'failed' || status === 'cancelled' || status === 'budget_exceeded' || status === 'incomplete') {
      return { state: 'failed', error: `Generation ${status}` };
    }
    return { state: 'pending' };
  }

  /** Download a URI-delivered video. The API key is sent as a header, never in the URL. */
  async download(uri: string): Promise<Buffer> {
    const res = await providerFetch(uri, {
      provider: 'Google video',
      headers: { 'x-goog-api-key': this.apiKey },
      timeoutMs: 300_000,
    });
    await ensureOk(res, 'Google video');
    return Buffer.from(await res.arrayBuffer());
  }

  /** Best-effort cancellation. Generation already billed cannot be refunded. */
  async cancel(id: string): Promise<void> {
    try {
      await this.client.interactions.cancel(id);
    } catch {
      /* best effort */
    }
  }
}

/** Split a scene into clip durations that fit the provider limits. */
export function splitDuration(total: number, maxClip: number, minClip: number = GOOGLE_VIDEO_LIMITS.minSeconds): number[] {
  if (total <= maxClip) return [Math.max(minClip, total)];
  const count = Math.ceil(total / maxClip);
  const base = total / count;
  return Array.from({ length: count }, () => Math.max(minClip, Math.round(base * 10) / 10));
}
