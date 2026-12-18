import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { StudioError, errorKindFromHttpStatus, redactString, toStudioError } from '@studio/shared';
import { providerFetch } from './http.js';
import type { StockAsset } from './pexels.js';

/**
 * Pixabay stock videos and images.
 *
 * Verified against the official API documentation (https://pixabay.com/api/docs/,
 * snapshot of 2026-12-02, read on 2026-12-08):
 * - GET https://pixabay.com/api/ (images) and https://pixabay.com/api/videos/ (videos),
 *   authenticated with the `key` query parameter (there is no header alternative).
 * - `q` is at most 100 characters; `per_page` is 3–200; `orientation` exists for
 *   images only ("all" | "horizontal" | "vertical"); `video_type` is "all" | "film" | "animation".
 * - Rate limit: 100 requests per 60 seconds per key, reported in X-RateLimit-Limit,
 *   X-RateLimit-Remaining and X-RateLimit-Reset (seconds). Exceeding it returns HTTP 429.
 * - "requests must be cached for 24 hours", "the API is made for real human requests;
 *   do not send lots of automated queries" and "Systematic mass downloads are not allowed".
 * - Images must be downloaded to your own server (no permanent hotlinking). Videos may be
 *   embedded, but storing them is recommended.
 * - Video renditions: large (usually 3840x2160, may be missing: empty url, size 0),
 *   medium (usually 1920x1080, older 1280x720), small, tiny.
 * - Image largeImageURL is at most 1280 px; fullHDURL (1920 px) is only returned for
 *   accounts approved for full API access.
 * - Errors use HTTP status codes with a plain-text body.
 * - Attribution: "show your users where the images and videos are from".
 *
 * The API key travels in the URL, so URLs are never logged or put in error messages.
 */

export const PIXABAY_LICENSE = 'Pixabay Content License';
export const PIXABAY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const API_IMAGES = 'https://pixabay.com/api/';
const API_VIDEOS = 'https://pixabay.com/api/videos/';
const DEFAULT_RATE_LIMIT = 100;
const RATE_WINDOW_MS = 60_000;

export type FrameOrientation = 'landscape' | 'portrait' | 'square';
type RenditionName = 'large' | 'medium' | 'small' | 'tiny';

export interface PixabayVideoRendition {
  url: string;
  width: number;
  height: number;
  size: number;
  thumbnail?: string;
}

export interface PixabayVideoHit {
  id: number;
  pageURL: string;
  type?: string;
  tags?: string;
  duration: number;
  videos: Partial<Record<RenditionName, PixabayVideoRendition>>;
  user: string;
  user_id: number;
}

export interface PixabayImageHit {
  id: number;
  pageURL: string;
  type?: string;
  tags?: string;
  webformatURL?: string;
  largeImageURL?: string;
  fullHDURL?: string;
  imageWidth: number;
  imageHeight: number;
  user: string;
  user_id: number;
}

export interface PixabaySearchResponse<T> {
  total: number;
  totalHits: number;
  hits: T[];
}

/** 24-hour response cache. Implemented by the API with the database so it survives restarts. */
export interface ResponseCache {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
}

export interface SearchResult<T> {
  hits: T[];
  /** Answered from the 24-hour cache (no request sent). */
  fromCache: boolean;
  /** The per-run request cap was reached and the answer was not cached. */
  capped: boolean;
}

// ---------------------------------------------------------------------------
// Rate limiting (per API key, per process)
// ---------------------------------------------------------------------------

/**
 * Sliding-window limiter that stays 10% under the limit Pixabay reports and
 * pauses entirely when the API says the window is exhausted.
 */
export class PixabayRateLimiter {
  private stamps: number[] = [];
  private blockedUntil = 0;
  private limit: number;

  constructor(
    limit = DEFAULT_RATE_LIMIT,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.limit = withMargin(limit);
  }

  /** Milliseconds to wait before the next request may be sent. */
  waitTime(): number {
    const t = this.now();
    this.stamps = this.stamps.filter((s) => t - s < RATE_WINDOW_MS);
    let wait = Math.max(0, this.blockedUntil - t);
    if (this.stamps.length >= this.limit) wait = Math.max(wait, this.stamps[0]! + RATE_WINDOW_MS - t);
    return wait;
  }

  record(): void {
    this.stamps.push(this.now());
  }

  /** Apply X-RateLimit-* response headers. */
  update(headers: Headers): void {
    const limit = Number(headers.get('x-ratelimit-limit'));
    if (Number.isFinite(limit) && limit > 0) this.limit = withMargin(limit);
    const remaining = headers.get('x-ratelimit-remaining');
    const reset = Number(headers.get('x-ratelimit-reset'));
    if (remaining !== null && Number(remaining) <= 0 && Number.isFinite(reset) && reset > 0) this.blockFor(reset * 1000);
  }

  blockFor(ms: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms);
  }

  get effectiveLimit(): number {
    return this.limit;
  }
}

function withMargin(limit: number): number {
  return Math.max(1, Math.floor(limit * 0.9));
}

const limiters = new Map<string, PixabayRateLimiter>();

/** One limiter per API key. The map is keyed by a hash so the key itself is not kept twice. */
export function pixabayLimiterFor(apiKey: string): PixabayRateLimiter {
  const id = createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
  let l = limiters.get(id);
  if (!l) {
    l = new PixabayRateLimiter();
    limiters.set(id, l);
  }
  return l;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface PixabayClientOptions {
  cache?: ResponseCache;
  limiter?: PixabayRateLimiter;
  /** Maximum API requests this client may send (cached answers do not count). */
  maxRequests?: number;
  /** Longest pause the client accepts to respect the rate limit before failing with rate_limit. */
  maxWaitMs?: number;
  signal?: AbortSignal;
}

export interface VideoSearch {
  q: string;
  videoType?: 'all' | 'film' | 'animation';
  safeSearch?: boolean;
  /** Minimum width and height (short side) of the footage. */
  minShortSide?: number;
}

export interface ImageSearch {
  q: string;
  orientation: FrameOrientation;
  safeSearch?: boolean;
  minWidth?: number;
  minHeight?: number;
}

export class PixabayClient {
  private sent = 0;
  private readonly limiter: PixabayRateLimiter;

  constructor(
    private readonly apiKey: string,
    private readonly opts: PixabayClientOptions = {},
  ) {
    if (!apiKey) throw new StudioError('auth', 'Pixabay: API key is missing');
    this.limiter = opts.limiter ?? pixabayLimiterFor(apiKey);
  }

  /** API requests actually sent by this client (cache hits excluded). */
  get requestsSent(): number {
    return this.sent;
  }

  async searchVideos(s: VideoSearch): Promise<SearchResult<PixabayVideoHit>> {
    const min = String(Math.max(0, Math.round(s.minShortSide ?? 0)));
    return this.search<PixabayVideoHit>(API_VIDEOS, {
      q: clampQuery(s.q),
      lang: 'en',
      video_type: s.videoType ?? 'all',
      safesearch: String(s.safeSearch ?? true),
      order: 'popular',
      per_page: '20',
      min_width: min,
      min_height: min,
    });
  }

  async searchImages(s: ImageSearch): Promise<SearchResult<PixabayImageHit>> {
    return this.search<PixabayImageHit>(API_IMAGES, {
      q: clampQuery(s.q),
      lang: 'en',
      image_type: 'photo',
      orientation: s.orientation === 'landscape' ? 'horizontal' : s.orientation === 'portrait' ? 'vertical' : 'all',
      safesearch: String(s.safeSearch ?? true),
      order: 'popular',
      per_page: '20',
      min_width: String(Math.max(0, Math.round(s.minWidth ?? 0))),
      min_height: String(Math.max(0, Math.round(s.minHeight ?? 0))),
    });
  }

  /** Verify the key with one small image search. Always sent (a cached answer would not prove the key works). */
  async test(): Promise<string> {
    await this.request(API_IMAGES, { q: 'nature', per_page: '3', safesearch: 'true' });
    return `Connected to Pixabay (rate limit: ${this.limiter.effectiveLimit} requests per minute used by this app).`;
  }

  private async search<T>(endpoint: string, params: Record<string, string>): Promise<SearchResult<T>> {
    const key = cacheKey(endpoint, params);
    if (this.opts.cache) {
      const hit = (await this.opts.cache.get(key)) as PixabaySearchResponse<T> | null | undefined;
      if (hit && Array.isArray(hit.hits)) return { hits: hit.hits, fromCache: true, capped: false };
    }
    if (this.opts.maxRequests !== undefined && this.sent >= this.opts.maxRequests) return { hits: [], fromCache: false, capped: true };
    const body = await this.request<PixabaySearchResponse<T>>(endpoint, params);
    if (this.opts.cache) await this.opts.cache.set(key, body, PIXABAY_CACHE_TTL_MS);
    return { hits: body.hits, fromCache: false, capped: false };
  }

  private async request<T extends { hits: unknown[] }>(endpoint: string, params: Record<string, string>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.throttle();
      const url = `${endpoint}?key=${encodeURIComponent(this.apiKey)}&${new URLSearchParams(params).toString()}`;
      this.limiter.record();
      this.sent++;
      let res: Response;
      try {
        res = await providerFetch(url, {
          provider: 'Pixabay',
          timeoutMs: 20_000,
          headers: { Accept: 'application/json' },
          ...(this.opts.signal ? { signal: this.opts.signal } : {}),
        });
      } catch (err) {
        throw this.scrub(err);
      }
      this.limiter.update(res.headers);
      if (res.status === 429 && attempt === 0) {
        // One polite retry after the window resets (the limiter now holds the pause).
        const reset = Number(res.headers.get('x-ratelimit-reset'));
        this.limiter.blockFor(Number.isFinite(reset) && reset > 0 ? reset * 1000 : RATE_WINDOW_MS);
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      if (!res.ok) throw await this.httpError(res);
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new StudioError('provider', 'Pixabay: the API returned an invalid JSON response');
      }
      if (!body || typeof body !== 'object' || !Array.isArray((body as { hits?: unknown }).hits)) {
        throw new StudioError('provider', 'Pixabay: unexpected response format');
      }
      return body as T;
    }
  }

  private async throttle(): Promise<void> {
    const wait = this.limiter.waitTime();
    if (wait <= 0) return;
    const max = this.opts.maxWaitMs ?? 65_000;
    if (wait > max) {
      throw new StudioError('rate_limit', `Pixabay: rate limit reached; next request allowed in ${Math.ceil(wait / 1000)} s`, {
        retryAfterMs: wait,
      });
    }
    await delay(wait, this.opts.signal);
  }

  private async httpError(res: Response): Promise<StudioError> {
    let text = '';
    try {
      text = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
    } catch {
      /* ignore */
    }
    const detail = this.scrubText(text);
    const suffix = detail ? ` — ${detail}` : '';
    if (res.status === 429) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      return new StudioError('rate_limit', `Pixabay: API rate limit exceeded (HTTP 429)${suffix}`, {
        httpStatus: 429,
        retryAfterMs: Number.isFinite(reset) && reset > 0 ? reset * 1000 : RATE_WINDOW_MS,
      });
    }
    if (res.status === 401 || res.status === 403 || (res.status === 400 && /key/i.test(text))) {
      return new StudioError('auth', `Pixabay: the API key was rejected (HTTP ${res.status})${suffix}. Check the key under Credentials.`, {
        httpStatus: res.status,
      });
    }
    if (res.status === 400) return new StudioError('validation', `Pixabay: invalid request (HTTP 400)${suffix}`, { httpStatus: 400 });
    const kind = res.status >= 500 ? 'provider' : errorKindFromHttpStatus(res.status);
    return new StudioError(kind, `Pixabay: HTTP ${res.status}${suffix}`, { httpStatus: res.status });
  }

  private scrubText(text: string): string {
    return redactString(this.apiKey ? text.split(this.apiKey).join('••••') : text);
  }

  private scrub(err: unknown): StudioError {
    const e = toStudioError(err);
    // The original error (and its cause chain) is dropped on purpose: it may carry the request URL.
    return new StudioError(e.kind, this.scrubText(e.message), {
      code: e.code,
      ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}),
      ...(e.httpStatus !== undefined ? { httpStatus: e.httpStatus } : {}),
    });
  }

  /**
   * Download one media file to `dest`. Only https URLs on Pixabay hosts are followed
   * (redirects are checked hop by hop), the content type must match the expected kind,
   * and the size is capped while streaming.
   */
  async downloadTo(
    rawUrl: string,
    dest: string,
    o: { kind: 'video' | 'image'; maxBytes: number },
  ): Promise<{ bytes: number; contentType: string }> {
    let url = assertPixabayMediaUrl(rawUrl);
    for (let hop = 0; hop <= 3; hop++) {
      let res: Response;
      try {
        res = await providerFetch(url.href, {
          provider: 'Pixabay',
          timeoutMs: 5 * 60_000,
          redirect: 'manual',
          ...(this.opts.signal ? { signal: this.opts.signal } : {}),
        });
      } catch (err) {
        throw this.scrub(err);
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!location) throw new StudioError('provider', 'Pixabay: redirect without a location');
        url = assertPixabayMediaUrl(new URL(location, url).href);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        if ([403, 404, 410].includes(res.status)) {
          throw new StudioError('not_found', `Pixabay: media file is no longer available (HTTP ${res.status})`, { httpStatus: res.status });
        }
        if (res.status === 429) throw new StudioError('rate_limit', 'Pixabay: download rate limited (HTTP 429)', { httpStatus: 429 });
        throw new StudioError(
          res.status >= 500 ? 'provider' : errorKindFromHttpStatus(res.status),
          `Pixabay: download failed (HTTP ${res.status})`,
          {
            httpStatus: res.status,
          },
        );
      }
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      const allowed = o.kind === 'video' ? /^video\/(mp4|webm|quicktime)$/ : /^image\/(jpeg|png|webp)$/;
      if (!allowed.test(contentType)) {
        await res.body?.cancel().catch(() => undefined);
        throw new StudioError('validation', `Pixabay: unexpected content type "${contentType || 'none'}" for a ${o.kind}`);
      }
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > o.maxBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw new StudioError('validation', `Pixabay: file is too large (${Math.round(declared / 1e6)} MB)`);
      }
      if (!res.body) throw new StudioError('provider', 'Pixabay: empty download');
      let bytes = 0;
      const cap = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > o.maxBytes) cb(new StudioError('validation', `Pixabay: file exceeds ${Math.round(o.maxBytes / 1e6)} MB`));
          else cb(null, chunk);
        },
      });
      try {
        await pipeline(
          Readable.fromWeb(res.body as unknown as NodeReadableStream<Uint8Array>),
          cap,
          createWriteStream(dest),
          ...(this.opts.signal ? [{ signal: this.opts.signal }] : []),
        );
      } catch (err) {
        await rm(dest, { force: true });
        if (err instanceof StudioError) throw err;
        if (this.opts.signal?.aborted) throw new StudioError('cancelled', 'Pixabay: download cancelled');
        throw new StudioError('network', `Pixabay: download interrupted (${this.scrubText(toStudioError(err).message)})`);
      }
      if (bytes === 0) throw new StudioError('provider', 'Pixabay: empty download');
      return { bytes, contentType };
    }
    throw new StudioError('validation', 'Pixabay: too many redirects');
  }
}

/** Media may only come from Pixabay's own hosts over https. */
export function assertPixabayMediaUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new StudioError('validation', 'Pixabay: invalid media URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !/^(?:[a-z0-9-]+\.)*pixabay\.com$/i.test(url.hostname)) {
    throw new StudioError('validation', `Pixabay: refusing to download from ${url.protocol}//${url.hostname}`);
  }
  return url;
}

function cacheKey(endpoint: string, params: Record<string, string>): string {
  const sorted = Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256')
    .update(`${endpoint}?${new URLSearchParams(sorted).toString()}`)
    .digest('hex');
}

function clampQuery(q: string): string {
  const s = q.replace(/\s+/g, ' ').trim();
  if (s.length <= 100) return s;
  const cut = s.slice(0, 100);
  return cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : 100).trim();
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new StudioError('cancelled', 'Pixabay: cancelled while waiting for the rate limit'));
      },
      { once: true },
    );
  });
}

// ---------------------------------------------------------------------------
// Selection (pure)
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'of',
  'and',
  'or',
  'with',
  'in',
  'on',
  'at',
  'for',
  'to',
  'from',
  'by',
  'into',
  'over',
  'under',
  'as',
  'is',
  'are',
  'this',
  'that',
  'its',
  'their',
  'showing',
  'shows',
  'shot',
  'shots',
  'scene',
  'video',
  'footage',
  'clip',
  'clean',
  'motion',
  'graphic',
  'graphics',
  'illustrating',
  'camera',
  'close',
  'closeup',
  'wide',
  'angle',
  'view',
  'slow',
  'cinematic',
  'style',
  'background',
  'text',
  'overlay',
  'no',
  'captions',
  'logos',
]);

export function pixabayKeywords(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)) {
    if (w.length > 2 && !STOP_WORDS.has(w) && !seen.has(w)) {
      seen.add(w);
      out.push(w);
    }
  }
  return out;
}

/**
 * Search queries for a scene, most specific first: keywords from the Gemini
 * scene description, a broader two-word version, then the video title.
 */
export function pixabayQueries(visualPrompt: string, title: string, suffix = ''): string[] {
  const kw = pixabayKeywords(visualPrompt);
  const extra = suffix.trim();
  const join = (words: string[]) => clampQuery([...words, extra].join(' '));
  const candidates = [join(kw.slice(0, 4)), join(kw.slice(0, 2)), join(pixabayKeywords(title).slice(0, 3))];
  return [...new Set(candidates.filter((q) => q.length > 0))];
}

export function orientationOf(width: number, height: number): FrameOrientation {
  if (width > height * 1.05) return 'landscape';
  if (height > width * 1.05) return 'portrait';
  return 'square';
}

const shortSide = (r: { width: number; height: number }) => Math.min(r.width, r.height);

/** Smallest rendition meeting the target resolution, otherwise the largest that is at least 720p. */
export function pickVideoRendition(
  hit: PixabayVideoHit,
  minShortSide: number,
  maxBytes: number,
): (PixabayVideoRendition & { name: RenditionName }) | null {
  const names: RenditionName[] = ['tiny', 'small', 'medium', 'large'];
  const list = names
    .map((name) => ({ name, ...hit.videos?.[name] }))
    .filter((r): r is PixabayVideoRendition & { name: RenditionName } => Boolean(r.url) && (r.width ?? 0) > 0 && (r.height ?? 0) > 0)
    .filter((r) => !r.size || r.size <= maxBytes)
    .sort((a, b) => shortSide(a) - shortSide(b));
  return list.find((r) => shortSide(r) >= minShortSide) ?? [...list].reverse().find((r) => shortSide(r) >= 720) ?? null;
}

export interface VideoChoice {
  hit: PixabayVideoHit;
  rendition: PixabayVideoRendition & { name: RenditionName };
  meetsResolution: boolean;
}

/**
 * Rank video hits for a scene: footage must match the frame orientation (any
 * orientation works for square frames, which are centre-cropped), meet the target
 * resolution if possible, and preferably last the whole scene. Already used
 * footage is a last resort, so scenes do not repeat the same clip.
 */
export function rankVideos(
  hits: PixabayVideoHit[],
  o: { orientation: FrameOrientation; minShortSide: number; sceneSeconds: number; used: Set<number>; maxBytes: number },
): VideoChoice[] {
  const out: (VideoChoice & { score: number })[] = [];
  hits.forEach((hit, index) => {
    if (!hit || typeof hit.id !== 'number' || !(hit.duration >= 2)) return;
    const rendition = pickVideoRendition(hit, o.minShortSide, o.maxBytes);
    if (!rendition) return;
    if (o.orientation !== 'square' && orientationOf(rendition.width, rendition.height) !== o.orientation) return;
    const meetsResolution = shortSide(rendition) >= o.minShortSide;
    const score = (meetsResolution ? 100 : 0) + (hit.duration >= o.sceneSeconds ? 20 : 0) - (o.used.has(hit.id) ? 60 : 0) - index * 0.5;
    out.push({ hit, rendition, meetsResolution, score });
  });
  return out.sort((a, b) => b.score - a.score).map(({ score: _s, ...c }) => c);
}

export interface ImageChoice {
  hit: PixabayImageHit;
  url: string;
  width: number;
  height: number;
}

/** Rank image hits. Uses the Full HD URL when the account has full API access, otherwise largeImageURL (max 1280 px). */
export function rankImages(hits: PixabayImageHit[], o: { orientation: FrameOrientation; used: Set<number> }): ImageChoice[] {
  const out: (ImageChoice & { score: number })[] = [];
  hits.forEach((hit, index) => {
    if (!hit || typeof hit.id !== 'number' || !(hit.imageWidth > 0) || !(hit.imageHeight > 0)) return;
    const url = hit.fullHDURL || hit.largeImageURL;
    if (!url) return;
    const maxSide = hit.fullHDURL ? 1920 : 1280;
    const scale = Math.min(1, maxSide / Math.max(hit.imageWidth, hit.imageHeight));
    const width = Math.round(hit.imageWidth * scale);
    const height = Math.round(hit.imageHeight * scale);
    if (o.orientation !== 'square' && orientationOf(width, height) !== o.orientation) return;
    const score = (hit.fullHDURL ? 10 : 0) - (o.used.has(hit.id) ? 60 : 0) - index * 0.5;
    out.push({ hit, url, width, height, score });
  });
  return out.sort((a, b) => b.score - a.score).map(({ score: _s, ...c }) => c);
}

function cleanName(user: string): string {
  // Drop control characters and angle brackets: the name ends up in logs, metadata and the UI.
  const safe = [...(user || '')].filter((ch) => ch.charCodeAt(0) >= 32 && ch !== '<' && ch !== '>').join('');
  return safe.trim().slice(0, 80) || 'unknown';
}

export function pixabayUserUrl(user: string, userId: number): string {
  return `https://pixabay.com/users/${encodeURIComponent(cleanName(user))}-${Math.trunc(userId)}/`;
}

export function videoChoiceToAsset(c: VideoChoice): StockAsset {
  return {
    kind: 'video',
    id: c.hit.id,
    downloadUrl: c.rendition.url,
    pageUrl: c.hit.pageURL,
    width: c.rendition.width,
    height: c.rendition.height,
    durationSeconds: c.hit.duration,
    attribution: `Video by ${cleanName(c.hit.user)} on Pixabay`,
    license: PIXABAY_LICENSE,
  };
}

export function imageChoiceToAsset(c: ImageChoice): StockAsset {
  return {
    kind: 'image',
    id: c.hit.id,
    downloadUrl: c.url,
    pageUrl: c.hit.pageURL,
    width: c.width,
    height: c.height,
    attribution: `Image by ${cleanName(c.hit.user)} on Pixabay`,
    license: PIXABAY_LICENSE,
  };
}
