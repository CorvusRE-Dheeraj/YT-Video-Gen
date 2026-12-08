import { StudioError } from '@studio/shared';
import { ensureOk, fetchJson, providerFetch } from './http.js';

/**
 * Pexels stock media (https://www.pexels.com/api/documentation/).
 * Media is free to use under the Pexels License; attribution is recorded with
 * every asset and shown in the video metadata.
 */

export interface StockAsset {
  kind: 'video' | 'image';
  id: number;
  downloadUrl: string;
  pageUrl: string;
  width: number;
  height: number;
  durationSeconds?: number;
  attribution: string;
  license: 'Pexels License';
}

type Orientation = 'landscape' | 'portrait' | 'square';

interface PexelsVideo {
  id: number;
  url: string;
  duration: number;
  user: { name: string; url: string };
  video_files: { link: string; quality: string | null; file_type: string; width: number | null; height: number | null }[];
}

interface PexelsPhoto {
  id: number;
  url: string;
  photographer: string;
  width: number;
  height: number;
  src: { original: string; large2x: string; large: string; landscape: string; portrait: string };
}

export function orientationFor(aspect: '16:9' | '9:16' | '1:1'): Orientation {
  return aspect === '9:16' ? 'portrait' : aspect === '1:1' ? 'square' : 'landscape';
}

export class PexelsClient {
  private static readonly BASE = 'https://api.pexels.com';

  constructor(private readonly apiKey: string) {
    if (!apiKey) throw new StudioError('auth', 'Pexels: API key is missing');
  }

  private headers() {
    return { Authorization: this.apiKey };
  }

  async searchVideo(query: string, orientation: Orientation, minDuration = 3): Promise<StockAsset | null> {
    const url = `${PexelsClient.BASE}/videos/search?query=${encodeURIComponent(query)}&orientation=${orientation}&per_page=10&size=medium`;
    const body = await fetchJson<{ videos: PexelsVideo[] }>(url, { provider: 'Pexels', headers: this.headers(), timeoutMs: 20_000 });
    for (const v of body.videos ?? []) {
      if (v.duration < minDuration) continue;
      const files = v.video_files
        .filter((f) => f.file_type === 'video/mp4' && f.width && f.height)
        .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
      const file = files.find((f) => (f.height ?? 0) <= 1920) ?? files[0];
      if (!file) continue;
      return {
        kind: 'video',
        id: v.id,
        downloadUrl: file.link,
        pageUrl: v.url,
        width: file.width ?? 0,
        height: file.height ?? 0,
        durationSeconds: v.duration,
        attribution: `Video by ${v.user.name} on Pexels`,
        license: 'Pexels License',
      };
    }
    return null;
  }

  async searchPhoto(query: string, orientation: Orientation): Promise<StockAsset | null> {
    const url = `${PexelsClient.BASE}/v1/search?query=${encodeURIComponent(query)}&orientation=${orientation}&per_page=5`;
    const body = await fetchJson<{ photos: PexelsPhoto[] }>(url, { provider: 'Pexels', headers: this.headers(), timeoutMs: 20_000 });
    const p = body.photos?.[0];
    if (!p) return null;
    return {
      kind: 'image',
      id: p.id,
      downloadUrl: p.src.large2x,
      pageUrl: p.url,
      width: p.width,
      height: p.height,
      attribution: `Photo by ${p.photographer} on Pexels`,
      license: 'Pexels License',
    };
  }

  /** Downloads only from Pexels' own CDN hosts (defence against redirect/SSRF tricks). */
  async download(asset: StockAsset): Promise<Buffer> {
    const host = new URL(asset.downloadUrl).hostname;
    // Pexels serves files from its own CDN; older video links point at Vimeo's player CDN.
    if (!/(^|\.)(pexels\.com|vimeo\.com)$/.test(host)) throw new StudioError('validation', `Pexels: unexpected download host ${host}`);
    const res = await providerFetch(asset.downloadUrl, { provider: 'Pexels', timeoutMs: 180_000 });
    await ensureOk(res, 'Pexels');
    return Buffer.from(await res.arrayBuffer());
  }

  async test(): Promise<string> {
    await fetchJson(`${PexelsClient.BASE}/v1/curated?per_page=1`, { provider: 'Pexels', headers: this.headers(), timeoutMs: 15_000 });
    return 'Connected to Pexels.';
  }
}
