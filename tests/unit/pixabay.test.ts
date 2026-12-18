import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialSpecFor, defaultNodeConfig, requireNodeDefinition } from '@studio/node-registry';
import {
  PixabayClient,
  PixabayRateLimiter,
  type PixabayImageHit,
  type PixabayVideoHit,
  type ResponseCache,
  assertPixabayMediaUrl,
  pickVideoRendition,
  pixabayQueries,
  rankImages,
  rankVideos,
  videoChoiceToAsset,
} from '@studio/provider-adapters';
import { StudioError, type WorkflowDefinition } from '@studio/shared';
import { validateWorkflow } from '@studio/workflow-engine';

// All tests stub fetch: no request ever leaves the machine.
const KEY = '12345678-abcdef0123456789abcdef01';

function video(id: number, o: { w: number; h: number; duration?: number; large?: boolean; user?: string }): PixabayVideoHit {
  const r = (scale: number) => ({
    url: `https://cdn.pixabay.com/video/x/${id}_${scale}.mp4`,
    width: o.w * scale,
    height: o.h * scale,
    size: 1000,
  });
  return {
    id,
    pageURL: `https://pixabay.com/videos/id-${id}/`,
    duration: o.duration ?? 12,
    videos: {
      large: o.large === false ? { url: '', width: 0, height: 0, size: 0 } : r(2),
      medium: r(1),
      small: r(2 / 3),
      tiny: r(0.5),
    },
    user: o.user ?? 'Someone',
    user_id: 42,
  };
}

function image(id: number, w: number, h: number, fullHd = false): PixabayImageHit {
  return {
    id,
    pageURL: `https://pixabay.com/photos/id-${id}/`,
    largeImageURL: `https://pixabay.com/get/${id}_1280.jpg`,
    ...(fullHd ? { fullHDURL: `https://pixabay.com/get/${id}_1920.jpg` } : {}),
    imageWidth: w,
    imageHeight: h,
    user: 'Photographer',
    user_id: 7,
  };
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-limit': '100',
      'x-ratelimit-remaining': '99',
      'x-ratelimit-reset': '60',
      ...headers,
    },
  });
}

function memoryCache(): ResponseCache & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return { store, get: async (k) => store.get(k) ?? null, set: async (k, v) => void store.set(k, v) };
}

describe('Pixabay search queries from Gemini scene descriptions', () => {
  it('builds specific-to-broad keyword queries within 100 characters', () => {
    const q = pixabayQueries(
      'Cinematic close-up shot of a solar panel farm in the desert at sunset, clean motion graphic overlay',
      'How solar energy works',
      'renewable',
    );
    expect(q[0]).toBe('solar panel farm desert renewable');
    expect(q[1]).toBe('solar panel renewable');
    expect(q[2]).toBe('how solar energy renewable');
    expect(new Set(q).size).toBe(q.length);
    const long = pixabayQueries('x'.repeat(30) + ' ' + 'y'.repeat(40) + ' ' + 'z'.repeat(40) + ' ' + 'w'.repeat(40), 'T');
    expect(long.every((s) => s.length <= 100)).toBe(true);
  });
});

describe('Pixabay footage selection', () => {
  it('picks the smallest Full HD rendition and skips a missing 4K version', () => {
    const r = pickVideoRendition(video(1, { w: 1920, h: 1080, large: false }), 1080, 1e9);
    expect(r).toMatchObject({ name: 'medium', width: 1920, height: 1080 });
    // Only 720p available: falls back to the best HD rendition.
    expect(pickVideoRendition(video(2, { w: 1280, h: 720, large: false }), 1080, 1e9)).toMatchObject({ width: 1280, height: 720 });
    // Below 720p everywhere: unusable.
    expect(pickVideoRendition(video(3, { w: 640, h: 360, large: false }), 720, 1e9)).toBeNull();
  });

  it('matches the frame orientation, prefers full-length Full HD clips and avoids reusing footage', () => {
    const hits = [
      video(10, { w: 1920, h: 1080, duration: 4 }),
      video(11, { w: 1080, h: 1920 }),
      video(12, { w: 1920, h: 1080, duration: 20 }),
    ];
    const landscape = rankVideos(hits, { orientation: 'landscape', minShortSide: 1080, sceneSeconds: 8, used: new Set(), maxBytes: 1e9 });
    expect(landscape.map((c) => c.hit.id)).toEqual([12, 10]);
    const portrait = rankVideos(hits, { orientation: 'portrait', minShortSide: 1080, sceneSeconds: 8, used: new Set(), maxBytes: 1e9 });
    expect(portrait.map((c) => c.hit.id)).toEqual([11]);
    expect(portrait[0]!.meetsResolution).toBe(true);
    const square = rankVideos(hits, { orientation: 'square', minShortSide: 1080, sceneSeconds: 8, used: new Set([12]), maxBytes: 1e9 });
    expect(square[square.length - 1]!.hit.id).toBe(12);
  });

  it('records attribution and the Pixabay licence for every asset', () => {
    const [choice] = rankVideos([video(5, { w: 1920, h: 1080, user: 'Ann<script>' })], {
      orientation: 'landscape',
      minShortSide: 1080,
      sceneSeconds: 5,
      used: new Set(),
      maxBytes: 1e9,
    });
    const asset = videoChoiceToAsset(choice!);
    expect(asset).toMatchObject({ kind: 'video', license: 'Pixabay Content License', pageUrl: 'https://pixabay.com/videos/id-5/' });
    expect(asset.attribution).toBe('Video by Annscript on Pixabay');
  });

  it('uses the Full HD image URL when available and filters by orientation', () => {
    const ranked = rankImages([image(1, 4000, 2250), image(2, 4000, 2250, true), image(3, 2000, 3000)], {
      orientation: 'landscape',
      used: new Set(),
    });
    expect(ranked.map((c) => c.hit.id)).toEqual([2, 1]);
    expect(ranked[0]).toMatchObject({ url: 'https://pixabay.com/get/2_1920.jpg', width: 1920, height: 1080 });
    expect(ranked[1]).toMatchObject({ width: 1280, height: 720 });
  });
});

describe('Pixabay rate limiter', () => {
  it('stays 10% under the limit and honours an exhausted window', () => {
    let now = 0;
    const l = new PixabayRateLimiter(100, () => now);
    for (let i = 0; i < 90; i++) l.record();
    expect(l.waitTime()).toBe(60_000);
    now = 60_001;
    expect(l.waitTime()).toBe(0);
    l.update(new Headers({ 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '30' }));
    expect(l.waitTime()).toBe(30_000);
  });
});

describe('PixabayClient (fetch stubbed)', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('searches videos with documented parameters and caches the answer for 24 hours', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ total: 1, totalHits: 1, hits: [video(1, { w: 1920, h: 1080 })] }));
    const cache = memoryCache();
    const client = new PixabayClient(KEY, { cache, limiter: new PixabayRateLimiter() });
    const first = await client.searchVideos({ q: 'solar farm', videoType: 'film', minShortSide: 1080 });
    const second = await client.searchVideos({ q: 'solar farm', videoType: 'film', minShortSide: 1080 });
    expect(first).toMatchObject({ fromCache: false, capped: false });
    expect(second).toMatchObject({ fromCache: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.requestsSent).toBe(1);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.origin + url.pathname).toBe('https://pixabay.com/api/videos/');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      key: KEY,
      q: 'solar farm',
      video_type: 'film',
      safesearch: 'true',
      per_page: '20',
      min_width: '1080',
      min_height: '1080',
    });
    // The cache never stores the key.
    expect(JSON.stringify([...cache.store.entries()])).not.toContain(KEY);
  });

  it('searches images with orientation and stops at the per-run request cap', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ total: 0, totalHits: 0, hits: [] }));
    const client = new PixabayClient(KEY, { cache: memoryCache(), maxRequests: 1, limiter: new PixabayRateLimiter() });
    await client.searchImages({ q: 'city', orientation: 'portrait', minWidth: 1080, minHeight: 1920 });
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.pathname).toBe('/api/');
    expect(url.searchParams.get('orientation')).toBe('vertical');
    expect(url.searchParams.get('image_type')).toBe('photo');
    const capped = await client.searchImages({ q: 'other', orientation: 'portrait' });
    expect(capped).toEqual({ hits: [], fromCache: false, capped: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports an invalid key as an auth error without revealing the key', async () => {
    fetchMock.mockResolvedValue(new Response(`[ERROR 400] Invalid or missing API key (${KEY})`, { status: 400 }));
    const err = await new PixabayClient(KEY, { limiter: new PixabayRateLimiter() }).test().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StudioError);
    expect((err as StudioError).kind).toBe('auth');
    expect((err as StudioError).retryable).toBe(false);
    expect((err as StudioError).message).not.toContain(KEY);
  });

  it('turns HTTP 429 into a retryable rate_limit error after one polite retry window', async () => {
    fetchMock.mockResolvedValue(new Response('API rate limit exceeded', { status: 429, headers: { 'x-ratelimit-reset': '40' } }));
    const client = new PixabayClient(KEY, { limiter: new PixabayRateLimiter(), maxWaitMs: 10 });
    const err = (await client.searchVideos({ q: 'sea' }).catch((e: unknown) => e)) as StudioError;
    expect(err.kind).toBe('rate_limit');
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBeGreaterThan(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never puts the key in network error messages', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error(`connect failed for https://pixabay.com/api/?key=${KEY}`), { code: 'ECONNRESET' }));
    const err = (await new PixabayClient(KEY, { limiter: new PixabayRateLimiter() })
      .searchImages({ q: 'x', orientation: 'landscape' })
      .catch((e: unknown) => e)) as StudioError;
    expect(err.kind).toBe('network');
    expect(err.message).not.toContain(KEY);
  });

  describe('secure downloads', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'pixabay-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('only accepts https URLs on Pixabay hosts', () => {
      expect(assertPixabayMediaUrl('https://cdn.pixabay.com/video/a.mp4').hostname).toBe('cdn.pixabay.com');
      for (const bad of [
        'http://cdn.pixabay.com/a.mp4',
        'https://pixabay.com.evil.test/a.mp4',
        'https://evil.test/a.mp4',
        'https://u:p@pixabay.com/a',
        'file:///etc/passwd',
      ]) {
        expect(() => assertPixabayMediaUrl(bad)).toThrow(StudioError);
      }
    });

    it('follows redirects only within Pixabay and writes the file', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn.pixabay.com/photo/1_1280.jpg' } }))
        .mockResolvedValueOnce(new Response(Buffer.from('jpegdata'), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
      const dest = path.join(dir, 'a.jpg');
      const r = await new PixabayClient(KEY).downloadTo('https://pixabay.com/get/1_1280.jpg', dest, { kind: 'image', maxBytes: 1000 });
      expect(r).toEqual({ bytes: 8, contentType: 'image/jpeg' });
      expect(await readFile(dest, 'utf8')).toBe('jpegdata');
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
    });

    it('rejects redirects off Pixabay, wrong content types and oversized files', async () => {
      const client = new PixabayClient(KEY);
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://evil.test/x.mp4' } }));
      await expect(
        client.downloadTo('https://cdn.pixabay.com/v.mp4', path.join(dir, 'v1.mp4'), { kind: 'video', maxBytes: 1e6 }),
      ).rejects.toThrow(/refusing to download/);
      fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }));
      await expect(
        client.downloadTo('https://cdn.pixabay.com/v.mp4', path.join(dir, 'v2.mp4'), { kind: 'video', maxBytes: 1e6 }),
      ).rejects.toThrow(/unexpected content type/);
      fetchMock.mockResolvedValueOnce(new Response(Buffer.alloc(2048), { status: 200, headers: { 'content-type': 'video/mp4' } }));
      const dest = path.join(dir, 'v3.mp4');
      await expect(client.downloadTo('https://cdn.pixabay.com/v.mp4', dest, { kind: 'video', maxBytes: 1024 })).rejects.toThrow(/exceeds/);
      await expect(stat(dest)).rejects.toThrow();
    });

    it('treats an expired media link as unavailable (not retryable)', async () => {
      fetchMock.mockResolvedValueOnce(new Response('gone', { status: 404 }));
      const err = (await new PixabayClient(KEY)
        .downloadTo('https://pixabay.com/get/1_1280.jpg', path.join(dir, 'x.jpg'), { kind: 'image', maxBytes: 1000 })
        .catch((e: unknown) => e)) as StudioError;
      expect(err.kind).toBe('not_found');
    });
  });
});

describe('Video Generation credential rule', () => {
  const def = requireNodeDefinition('video.generate');
  const cfg = (provider: string) => ({ ...defaultNodeConfig('video.generate'), provider });

  it('asks for the credential that matches the selected provider', () => {
    expect(credentialSpecFor(def, cfg('demo'))).toBeNull();
    expect(credentialSpecFor(def, cfg('pixabay_video'))).toMatchObject({
      providers: ['pixabay'],
      label: 'Pixabay API key',
      requiredInRealMode: true,
    });
    expect(credentialSpecFor(def, cfg('pixabay_images'))?.providers).toEqual(['pixabay']);
    expect(credentialSpecFor(def, cfg('stock_video'))?.providers).toEqual(['pexels']);
    expect(credentialSpecFor(def, cfg('google_video'))?.providers).toEqual(['gemini']);
  });

  function workflow(provider: string, credentialId: string | null): WorkflowDefinition {
    const node = (id: string, type: string, extra: Record<string, unknown> = {}) => ({
      id,
      type,
      position: { x: 0, y: 0 },
      data: { config: { ...defaultNodeConfig(type), ...extra }, credentialId: null as string | null },
    });
    const v = node('v', 'video.generate', { provider });
    v.data.credentialId = credentialId;
    const g = node('g', 'ai.gemini');
    g.data.credentialId = 'gem';
    return {
      nodes: [node('m', 'trigger.manual'), node('p', 'input.prompt'), g, v],
      edges: [
        { id: 'e1', source: 'm', target: 'p', sourceHandle: null, targetHandle: null },
        { id: 'e2', source: 'p', target: 'g', sourceHandle: null, targetHandle: null },
        { id: 'e3', source: 'g', target: 'v', sourceHandle: null, targetHandle: null },
      ],
      settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
    };
  }
  const creds = new Map([
    ['gem', 'gemini'],
    ['pix', 'pixabay'],
    ['pex', 'pexels'],
  ]);
  const codesFor = (provider: string, cred: string | null, demoMode = false) =>
    validateWorkflow(workflow(provider, cred), { demoMode, credentials: creds })
      .issues.filter((i) => i.nodeId === 'v')
      .map((i) => i.code);

  it('validates Pixabay credentials in real mode and needs none in demo mode', () => {
    expect(codesFor('pixabay_video', 'pix')).toEqual([]);
    expect(codesFor('pixabay_video', null)).toContain('CREDENTIAL_REQUIRED');
    expect(codesFor('pixabay_video', 'pex')).toContain('CREDENTIAL_TYPE');
    expect(codesFor('pixabay_video', null, true)).toEqual([]);
    // Existing providers keep working.
    expect(codesFor('stock_video', 'pex')).toEqual([]);
    expect(codesFor('google_video', 'gem')).toEqual([]);
  });
});
