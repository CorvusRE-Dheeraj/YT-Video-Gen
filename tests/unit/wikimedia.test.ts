import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultNodeConfig, requireNodeDefinition } from '@studio/node-registry';
import {
  type CommonsFile,
  type ResponseCache,
  WIKIMEDIA_API,
  WIKIMEDIA_UNAVAILABLE,
  WikimediaClient,
  WikimediaGate,
  assertWikimediaMediaUrl,
  classifyLicense,
  commonsCreditLine,
  commonsDisplayTitle,
  commonsRelevance,
  htmlToText,
  isWikimediaUnavailable,
  parseCommonsPages,
  parseRetryAfterMs,
  pickCommonsVideoRendition,
  rankCommonsImages,
  rankCommonsVideos,
  simplifySearchKeyword,
  stillMotionFilter,
  stillMotionFor,
  wikimediaBackoffMs,
  wikimediaUserAgent,
} from '@studio/provider-adapters';
import { StudioError, type WorkflowDefinition, videoContentSchema } from '@studio/shared';
import { decideRetry, validateWorkflow } from '@studio/workflow-engine';
import { MEDIA_CREDITS_HEADER, appendMediaCredits, withMediaCredits } from '../../apps/api/src/engine/handlers/helpers';
import { wikimediaKeywords, wikimediaQueries } from '../../apps/api/src/engine/handlers/video';

// All tests stub fetch: no request ever reaches Wikimedia.
const UA = wikimediaUserAgent('ops@example.test');

/** A page shaped like the live formatversion=2 response (prop=videoinfo), verified 2026-12-15. */
function videoPage(
  pageid: number,
  o: {
    title?: string;
    license?: string;
    licenseUrl?: string;
    artist?: string;
    duration?: number;
    width?: number;
    height?: number;
    derivatives?: { w: number; h: number; key: string; type?: string }[];
    description?: string;
    categories?: string;
    restrictions?: string;
  } = {},
) {
  const width = o.width ?? 1920;
  const height = o.height ?? 1080;
  return {
    pageid,
    ns: 6,
    title: o.title ?? `File:Ocean waves at sunset ${pageid}.webm`,
    videoinfo: [
      {
        size: 50_000_000,
        width,
        height,
        duration: o.duration ?? 30,
        url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/Ocean_${pageid}.webm`,
        descriptionurl: `https://commons.wikimedia.org/wiki/File:Ocean_${pageid}.webm`,
        mime: 'video/webm',
        mediatype: 'VIDEO',
        extmetadata: {
          LicenseShortName: { value: o.license ?? 'CC BY 4.0', source: 'commons-desc-page' },
          LicenseUrl: { value: o.licenseUrl ?? 'https://creativecommons.org/licenses/by/4.0', source: 'commons-desc-page' },
          AttributionRequired: { value: 'true', source: 'commons-desc-page' },
          Copyrighted: { value: 'True', source: 'commons-desc-page' },
          Artist: { value: o.artist ?? '<a href="//commons.wikimedia.org/wiki/User:Jane">Jane Doe</a>', source: 'commons-desc-page' },
          ImageDescription: { value: o.description ?? 'Waves breaking on a beach', source: 'commons-desc-page' },
          Categories: { value: o.categories ?? 'Ocean waves|Beaches', source: 'commons-categories' },
          ...(o.restrictions ? { Restrictions: { value: o.restrictions, source: 'commons-desc-page' } } : {}),
        },
        derivatives: (
          o.derivatives ?? [
            { w: 640, h: 360, key: '360p.vp9.webm' },
            { w: 1280, h: 720, key: '720p.vp9.webm' },
            { w: 1920, h: 1080, key: '1080p.vp9.webm' },
          ]
        ).map((d) => ({
          src: `https://upload.wikimedia.org/wikipedia/commons/transcoded/a/ab/Ocean_${pageid}.webm/Ocean_${pageid}.webm.${d.key}`,
          type: d.type ?? 'video/webm; codecs="vp9, opus"',
          transcodekey: d.key,
          width: d.w,
          height: d.h,
        })),
      },
    ],
  };
}

function imagePage(pageid: number, o: { title?: string; license?: string; licenseUrl?: string; width?: number; height?: number } = {}) {
  const width = o.width ?? 4000;
  const height = o.height ?? 2250;
  return {
    pageid,
    ns: 6,
    title: o.title ?? `File:Ocean beach ${pageid}.jpg`,
    imageinfo: [
      {
        size: 3_000_000,
        width,
        height,
        thumburl: `https://upload.wikimedia.org/wikipedia/commons/thumb/c/cd/Beach_${pageid}.jpg/1920px-Beach_${pageid}.jpg`,
        thumbwidth: 1920,
        thumbheight: Math.round((1920 * height) / width),
        url: `https://upload.wikimedia.org/wikipedia/commons/c/cd/Beach_${pageid}.jpg`,
        descriptionurl: `https://commons.wikimedia.org/wiki/File:Beach_${pageid}.jpg`,
        mime: 'image/jpeg',
        mediatype: 'BITMAP',
        extmetadata: {
          LicenseShortName: { value: o.license ?? 'CC0' },
          LicenseUrl: { value: o.licenseUrl ?? 'http://creativecommons.org/publicdomain/zero/1.0/deed.en' },
          AttributionRequired: { value: 'false' },
          Artist: { value: 'John Roe' },
        },
      },
    ],
  };
}

function body(pages: unknown[]) {
  return { batchcomplete: true, query: { pages } };
}

function files(pages: unknown[]): CommonsFile[] {
  return parseCommonsPages(body(pages));
}

function jsonResponse(data: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

function memoryCache(): ResponseCache & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return { store, get: async (k) => store.get(k) ?? null, set: async (k, v) => void store.set(k, v) };
}

const RANK = {
  keywords: ['ocean waves', 'beach'],
  orientation: 'landscape' as const,
  minShortSide: 1080,
  fallbackShortSide: 480,
  sceneSeconds: 8,
  used: new Set<number>(),
  recentlyUsed: new Set<number>(),
};

describe('Wikimedia response parsing', () => {
  it('parses videoinfo pages with derivatives and strips HTML from metadata', () => {
    const [f] = files([videoPage(11)]);
    expect(f).toMatchObject({
      pageId: 11,
      mediaType: 'VIDEO',
      mime: 'video/webm',
      durationSeconds: 30,
      descriptionUrl: 'https://commons.wikimedia.org/wiki/File:Ocean_11.webm',
    });
    expect(f!.meta.artist).toBe('Jane Doe');
    expect(f!.meta.categories).toEqual(['Ocean waves', 'Beaches']);
    expect(f!.derivatives.map((d) => d.mime)).toEqual(['video/webm', 'video/webm', 'video/webm']);
    expect(f!.derivatives[2]).toMatchObject({ width: 1920, height: 1080, key: '1080p.vp9.webm' });
  });

  it('parses imageinfo pages with the scaled thumbnail', () => {
    const [f] = files([imagePage(5)]);
    expect(f!.thumb).toMatchObject({ width: 1920, height: 1080, mime: 'image/jpeg', key: 'thumb' });
    expect(f!.mediaType).toBe('BITMAP');
  });

  it('skips malformed entries and non-array bodies', () => {
    expect(parseCommonsPages({ query: { pages: [{ pageid: 1 }, null, { title: 'x' }] } })).toEqual([]);
    expect(parseCommonsPages({})).toEqual([]);
    expect(parseCommonsPages(null)).toEqual([]);
  });

  it('turns HTML into a single safe line', () => {
    expect(htmlToText('<b>A</b> &amp; <i>B</i><script>x</script> &lt;tag&gt;\u0007')).toBe('A & B x tag');
    expect(htmlToText('x'.repeat(50), 10)).toHaveLength(10);
    expect(commonsDisplayTitle('File:Ocean_surface waves 06.ogv')).toBe('Ocean surface waves 06');
  });
});

describe('Wikimedia licence checks (public domain, CC0 and CC BY only)', () => {
  const meta = (m: Partial<CommonsFile['meta']>): CommonsFile['meta'] => ({
    licenseShortName: '',
    licenseUrl: '',
    usageTerms: '',
    attributionRequired: null,
    copyrighted: null,
    nonFree: false,
    restrictions: '',
    artist: 'Jane',
    credit: '',
    objectName: '',
    description: '',
    categories: [],
    ...m,
  });

  it('accepts CC0, public domain and CC BY', () => {
    expect(
      classifyLicense(meta({ licenseShortName: 'CC0', licenseUrl: 'http://creativecommons.org/publicdomain/zero/1.0/deed.en' })),
    ).toMatchObject({
      ok: true,
      license: { id: 'cc0', attributionRequired: false },
    });
    expect(classifyLicense(meta({ licenseShortName: 'Public domain', copyrighted: false }))).toMatchObject({
      ok: true,
      license: { id: 'public-domain' },
    });
    expect(
      classifyLicense(meta({ licenseShortName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0' })),
    ).toMatchObject({
      ok: true,
      license: { id: 'cc-by', name: 'CC BY 4.0', attributionRequired: true },
    });
    expect(classifyLicense(meta({ licenseShortName: 'CC BY 2.0' }))).toMatchObject({ ok: true, license: { name: 'CC BY 2.0' } });
  });

  it.each([
    ['share-alike', { licenseShortName: 'CC BY-SA 4.0', licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0' }],
    ['non-commercial', { licenseShortName: 'CC BY-NC 4.0' }],
    ['no-derivatives', { licenseShortName: 'CC BY-ND 3.0' }],
    ['GFDL', { licenseShortName: 'GFDL' }],
    ['multi-licensed', { licenseShortName: 'CC BY 3.0, GFDL' }],
    ['missing', {}],
    ['name/url disagree', { licenseShortName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/2.0' }],
    ['PD but copyrighted', { licenseShortName: 'Public domain', copyrighted: true }],
    ['non-free', { licenseShortName: 'CC BY 4.0', nonFree: true }],
    ['restrictions', { licenseShortName: 'CC0', restrictions: 'trademarked' }],
    ['CC BY without author', { licenseShortName: 'CC BY 4.0', artist: '', credit: '' }],
    ['unknown', { licenseShortName: 'Attribution only' }],
  ])('rejects %s', (_label, m) => {
    expect(classifyLicense(meta(m as Partial<CommonsFile['meta']>)).ok).toBe(false);
  });

  it('builds a credit line with author, licence link, source and changes', () => {
    const [f] = files([videoPage(3, { title: 'File:Ocean_waves.webm' })]);
    const lic = classifyLicense(f!.meta);
    if (!lic.ok) throw new Error(lic.reason);
    expect(commonsCreditLine(f!, lic.license, 'modified: trimmed')).toBe(
      '"Ocean waves" by Jane Doe, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0), via Wikimedia Commons: https://commons.wikimedia.org/wiki/File:Ocean_3.webm — modified: trimmed',
    );
  });
});

describe('Wikimedia footage selection', () => {
  it('scores relevance by stemmed keyword matches in title, description and categories', () => {
    const [f] = files([videoPage(1, { title: 'File:Waves on the ocean.webm' })]);
    const r = commonsRelevance(f!, ['ocean waves', 'mountain']);
    expect(r.matched.sort()).toEqual(['ocean', 'wave']);
    expect(commonsRelevance(f!, ['spaceship']).matched).toEqual([]);
  });

  it('prefers the smallest Full HD transcode, then falls back to a lower resolution', () => {
    const [f] = files([videoPage(1)]);
    expect(pickCommonsVideoRendition(f!, { minShortSide: 1080, fallbackShortSide: 480, maxBytes: 1e9 })).toMatchObject({
      key: '1080p.vp9.webm',
      meetsResolution: true,
    });
    expect(pickCommonsVideoRendition(f!, { minShortSide: 720, fallbackShortSide: 480, maxBytes: 1e9 })).toMatchObject({
      key: '720p.vp9.webm',
    });
    const [low] = files([videoPage(2, { width: 1280, height: 720, derivatives: [{ w: 640, h: 360, key: '360p.vp9.webm' }] })]);
    // Original (720p, 50 MB) is better than the 360p transcode but does not meet 1080p.
    expect(pickCommonsVideoRendition(low!, { minShortSide: 1080, fallbackShortSide: 480, maxBytes: 1e9 })).toMatchObject({
      key: 'original',
      meetsResolution: false,
    });
    expect(pickCommonsVideoRendition(low!, { minShortSide: 1080, fallbackShortSide: 480, maxBytes: 1e6 })).toBeNull();
  });

  it('ranks relevant, licence-compatible videos and reports every rejection', () => {
    const rejected: string[] = [];
    const ranked = rankCommonsVideos(
      files([
        videoPage(1, { license: 'CC BY-SA 4.0', licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0' }),
        videoPage(2, { title: 'File:Spaceship launch.webm', description: 'Rocket', categories: 'Rockets' }),
        videoPage(3, { duration: 1 }),
        videoPage(4, { duration: 3600 }),
        videoPage(5),
        videoPage(6, { width: 1080, height: 1920, derivatives: [{ w: 1080, h: 1920, key: '1080p.vp9.webm' }] }),
      ]),
      { ...RANK, onReject: (f, reason) => rejected.push(`${f.pageId}:${reason}`) },
    );
    expect(ranked.map((c) => c.file.pageId)).toEqual([5, 6]); // portrait footage is allowed but ranked lower
    expect(ranked[1]!.orientationMatches).toBe(false);
    expect(rejected).toEqual([
      expect.stringMatching(/^1:licence not accepted/),
      '2:not relevant to the scene',
      '3:too short',
      expect.stringMatching(/^4:too long/),
    ]);
  });

  it('avoids footage used earlier in the run and in recent runs', () => {
    const list = files([videoPage(1), videoPage(2), videoPage(3)]);
    expect(rankCommonsVideos(list, { ...RANK, used: new Set([1]) })[0]!.file.pageId).toBe(2);
    expect(rankCommonsVideos(list, { ...RANK, used: new Set([1]), recentlyUsed: new Set([2]) })[0]!.file.pageId).toBe(3);
    // Everything used: still returns candidates (last resort) but used ones rank last.
    expect(rankCommonsVideos(list, { ...RANK, used: new Set([1, 2]) }).map((c) => c.file.pageId)).toEqual([3, 1, 2]);
  });

  it('ranks images for the animated fallback and rejects small or incompatible ones', () => {
    const ranked = rankCommonsImages(
      files([
        imagePage(1, { width: 400, height: 300 }),
        imagePage(2, { license: 'CC BY-SA 3.0', licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0' }),
        imagePage(3),
      ]),
      RANK,
    );
    expect(ranked.map((c) => c.file.pageId)).toEqual([3]);
    expect(ranked[0]!.rendition.key).toBe('thumb');
  });
});

describe('Animated stills', () => {
  it('chooses a deterministic, varied camera move', () => {
    expect(stillMotionFor('exec:1')).toBe(stillMotionFor('exec:1'));
    const moves = new Set(Array.from({ length: 30 }, (_, i) => stillMotionFor(`exec:${i}`)));
    expect(moves.size).toBeGreaterThan(2);
  });

  it('builds an eased zoompan filter at the exact frame size', () => {
    const f = stillMotionFilter('pan-right', 1080, 1920, 30, 240);
    expect(f).toContain('scale=2160:3840:force_original_aspect_ratio=increase');
    expect(f).toContain('zoompan=');
    expect(f).toContain('d=240:s=1080x1920:fps=30');
    expect(f).toContain('cos(PI*');
    expect(f.endsWith('format=yuv420p')).toBe(true);
  });
});

describe('Wikimedia User-Agent and helpers', () => {
  it('requires contact details and never invents them', () => {
    expect(() => wikimediaUserAgent('')).toThrow(/WIKIMEDIA_CONTACT/);
    expect(() => wikimediaUserAgent('abc')).toThrow(StudioError);
    expect(UA).toMatch(/^AIWorkflowStudioBot\/\S+ \(ops@example\.test\) studio-provider-adapters\/\S+ node\//);
    expect(wikimediaUserAgent('https://example.test/contact\r\nX-Evil: 1')).not.toMatch(/[\r\n]/);
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    expect(parseRetryAfterMs('5')).toBe(5000);
    expect(parseRetryAfterMs(new Date(Date.UTC(2026, 0, 1, 0, 0, 10)).toUTCString(), Date.UTC(2026, 0, 1))).toBe(10_000);
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('soon')).toBeUndefined();
  });

  it('only downloads from Wikimedia upload hosts over https', () => {
    expect(assertWikimediaMediaUrl('https://upload.wikimedia.org/x.webm').hostname).toBe('upload.wikimedia.org');
    expect(() => assertWikimediaMediaUrl('http://upload.wikimedia.org/x.webm')).toThrow(StudioError);
    expect(() => assertWikimediaMediaUrl('https://evil.test/x.webm')).toThrow(StudioError);
    expect(() => assertWikimediaMediaUrl('https://upload.wikimedia.org.evil.test/x')).toThrow(StudioError);
  });
});

describe('WikimediaGate', () => {
  it('runs API requests one at a time', async () => {
    const gate = new WikimediaGate();
    let active = 0;
    let maxActive = 0;
    const task = () =>
      gate.api(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      });
    await Promise.all([task(), task(), task()]);
    expect(maxActive).toBe(1);
  });

  it('applies server-requested pauses', () => {
    let now = 1_000;
    const gate = new WikimediaGate(() => now);
    gate.pause(7_000);
    expect(gate.waitMs).toBe(7_000);
    now += 2_000;
    expect(gate.waitMs).toBe(5_000);
  });

  it('allows at most two concurrent downloads', async () => {
    const gate = new WikimediaGate();
    let active = 0;
    let maxActive = 0;
    const dl = () =>
      gate.download(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      });
    await Promise.all([dl(), dl(), dl(), dl()]);
    expect(maxActive).toBe(2);
  });
});

describe('WikimediaClient (fetch stubbed)', () => {
  const fetchMock = vi.fn();
  let dir: string;
  beforeEach(async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    dir = await mkdtemp(path.join(tmpdir(), 'wm-'));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  const client = (o: Partial<ConstructorParameters<typeof WikimediaClient>[0]> = {}) =>
    new WikimediaClient({ userAgent: UA, gate: new WikimediaGate(), maxWaitMs: 5_000, backoffBaseMs: 10, ...o });

  it('sends the documented query with an identifiable User-Agent and maxlag', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(body([videoPage(1)])));
    const r = await client().searchVideos('ocean waves');
    expect(r.files).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    const u = new URL(String(url));
    expect(`${u.origin}${u.pathname}`).toBe(WIKIMEDIA_API);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      action: 'query',
      format: 'json',
      formatversion: '2',
      maxlag: '5',
      generator: 'search',
      gsrnamespace: '6',
      gsrsearch: 'filetype:video ocean waves',
      prop: 'videoinfo',
    });
    expect(u.searchParams.get('viprop')).toContain('derivatives');
    expect(new Headers((init as RequestInit).headers).get('user-agent')).toBe(UA);
  });

  it('caches answers for 24 hours and stops at the request cap', async () => {
    const cache = memoryCache();
    fetchMock.mockImplementation(async () => jsonResponse(body([imagePage(1)])));
    const c = client({ cache, maxRequests: 1 });
    expect((await c.searchImages('beach')).fromCache).toBe(false);
    expect((await c.searchImages('beach')).fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await c.searchImages('mountain')).toMatchObject({ capped: true, files: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(c.requestsSent).toBe(1);
  });

  it('honours Retry-After on HTTP 429 and then succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(jsonResponse(body([videoPage(1)])));
    const started = Date.now();
    const r = await client().searchVideos('ocean');
    expect(r.files).toHaveLength(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails with a retryable rate_limit error when the requested pause is too long', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 429, headers: { 'retry-after': '3600' } }));
    const err = await client()
      .searchVideos('ocean')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StudioError);
    expect(err).toMatchObject({ kind: 'rate_limit', retryable: true });
    expect((err as StudioError).retryAfterMs).toBe(3_600_000);
  });

  it('retries the maxlag error (HTTP 200) after the Retry-After pause', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: 'maxlag', info: 'Waiting for a database server: 6 seconds lagged.' } },
          { headers: { 'retry-after': '1' } },
        ),
      )
      .mockResolvedValueOnce(jsonResponse(body([videoPage(1)])));
    expect((await client().searchVideos('ocean')).files).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('maps 403 to a permission error that points at WIKIMEDIA_CONTACT, and API errors to provider errors', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Please set a user-agent', { status: 403 }));
    await expect(client().searchVideos('ocean')).rejects.toMatchObject({
      kind: 'permission',
      message: expect.stringMatching(/WIKIMEDIA_CONTACT/),
    });
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 'badvalue', info: '<b>bad</b>' } }));
    await expect(client().searchVideos('ocean')).rejects.toMatchObject({
      kind: 'provider',
      message: expect.stringMatching(/badvalue: bad/),
    });
  });

  it('stops immediately when cancelled', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(client({ signal: ac.signal }).searchVideos('ocean')).rejects.toMatchObject({ kind: 'cancelled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('downloads', () => {
    it('downloads from upload.wikimedia.org with the User-Agent and checks the content type', async () => {
      fetchMock.mockResolvedValueOnce(new Response(Buffer.from('webmdata'), { status: 200, headers: { 'content-type': 'video/webm' } }));
      const dest = path.join(dir, 'a.webm');
      const r = await client().downloadTo('https://upload.wikimedia.org/x.webm', dest, { kind: 'video', maxBytes: 1000 });
      expect(r).toEqual({ bytes: 8, contentType: 'video/webm' });
      expect(await readFile(dest, 'utf8')).toBe('webmdata');
      expect(new Headers((fetchMock.mock.calls[0]![1] as RequestInit).headers).get('user-agent')).toBe(UA);
    });

    it('refuses redirects to other hosts, wrong content types and oversized files', async () => {
      const dest = path.join(dir, 'b');
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://evil.test/x.webm' } }));
      await expect(
        client().downloadTo('https://upload.wikimedia.org/x.webm', dest, { kind: 'video', maxBytes: 1000 }),
      ).rejects.toMatchObject({
        kind: 'validation',
      });
      fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }));
      await expect(
        client().downloadTo('https://upload.wikimedia.org/x.jpg', dest, { kind: 'image', maxBytes: 1000 }),
      ).rejects.toMatchObject({
        kind: 'validation',
      });
      fetchMock.mockResolvedValueOnce(new Response(Buffer.alloc(2048), { status: 200, headers: { 'content-type': 'video/mp4' } }));
      await expect(
        client().downloadTo('https://upload.wikimedia.org/x.mp4', dest, { kind: 'video', maxBytes: 1000 }),
      ).rejects.toMatchObject({
        kind: 'validation',
      });
      fetchMock.mockResolvedValueOnce(new Response('gone', { status: 404 }));
      await expect(
        client().downloadTo('https://upload.wikimedia.org/x.mp4', dest, { kind: 'video', maxBytes: 1000 }),
      ).rejects.toMatchObject({
        kind: 'not_found',
      });
    });
  });
});

describe('Scene keywords from Gemini', () => {
  const scene = {
    sceneId: 1,
    durationSeconds: 6,
    narration: 'n',
    visualPrompt: 'Cinematic aerial shot of ocean waves crashing on a rocky beach at sunset',
    subtitleText: 's',
    transition: 'cut' as const,
    searchKeywords: ['ocean waves', 'rocky beach'],
  };

  it('accepts optional searchKeywords and drops malformed values instead of failing the script', () => {
    const base = {
      title: 'Oceans',
      description: 'd',
      language: 'en',
      durationSeconds: 10,
      aspectRatio: '16:9',
      script: 's',
      tags: [],
      hashtags: [],
      thumbnailPrompt: 't',
      callToAction: '',
    };
    expect(videoContentSchema.parse({ ...base, scenes: [scene] }).scenes[0]!.searchKeywords).toEqual(['ocean waves', 'rocky beach']);
    const { searchKeywords: _k, ...withoutKeywords } = scene;
    expect(videoContentSchema.parse({ ...base, scenes: [withoutKeywords] }).scenes[0]!.searchKeywords).toBeUndefined();
    expect(videoContentSchema.parse({ ...base, scenes: [{ ...scene, searchKeywords: 'oops' }] }).scenes[0]!.searchKeywords).toBeUndefined();
  });

  it('searches with the model keywords first, then the visual prompt (at most 2 short phrases per scene)', () => {
    const q = wikimediaQueries(scene, 'Oceans', '');
    expect(q).toEqual(['ocean waves', 'rocky beach']);
    expect(wikimediaQueries({ ...scene, searchKeywords: undefined }, 'Oceans', 'nature')[0]).toBe('aerial ocean waves nature');
    expect(wikimediaKeywords(scene, '')).toEqual(expect.arrayContaining(['ocean waves', 'rocky beach', 'aerial', 'waves']));
  });

  it('simplifies long model keywords and never repeats a phrase already searched in the run', () => {
    expect(simplifySearchKeyword('Cinematic 4K drone footage of Ocean Waves!')).toBe('drone ocean waves');
    expect(simplifySearchKeyword('"stock video": sunset (beach) -- HD')).toBe('sunset beach');
    expect(simplifySearchKeyword('a b')).toBe('');
    const noisy = { ...scene, searchKeywords: ['Cinematic stock footage of ocean waves crashing at golden hour', 'rocky beach'] };
    expect(wikimediaQueries(noisy, 'Oceans', '')).toEqual(['ocean waves crashing', 'rocky beach']);
    // Phrases sent by earlier scenes are skipped, so the next candidate is used instead.
    const next = wikimediaQueries(noisy, 'Oceans', '', new Set(['ocean waves crashing', 'rocky beach']));
    expect(next).not.toContain('ocean waves crashing');
    expect(next).not.toContain('rocky beach');
    expect(next.length).toBeLessThanOrEqual(2);
  });
});

describe('Wikimedia busy handling (simulated server-busy responses)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());
  const busy = (headers: Record<string, string> = {}) =>
    jsonResponse(
      { error: { code: 'cirrussearch-too-busy-error', info: 'Search is currently too busy. Please try again later.' } },
      { headers },
    );
  const ok = () => jsonResponse(body([videoPage(1)]));
  const client = (gate = new WikimediaGate(), o: Partial<ConstructorParameters<typeof WikimediaClient>[0]> = {}) =>
    new WikimediaClient({ userAgent: UA, gate, maxWaitMs: 5_000, backoffBaseMs: 10, cooldownMs: 60_000, ...o });

  it('treats cirrussearch-too-busy-error as transient: backs off and succeeds without failing', async () => {
    const waits: { reason: string; waitMs: number; attempt: number }[] = [];
    fetchMock.mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy()).mockResolvedValueOnce(ok());
    const r = await client(undefined, { onWait: (e) => void waits.push(e) }).searchVideos('ocean');
    expect(r.files).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(waits.map((w) => [w.reason, w.attempt])).toEqual([
      ['cirrussearch-too-busy-error', 1],
      ['cirrussearch-too-busy-error', 2],
    ]);
    // Exponential: the second wait window is twice the first (base 10 ms → 5-10 ms, then 10-20 ms).
    expect(waits[0]!.waitMs).toBeGreaterThanOrEqual(5);
    expect(waits[0]!.waitMs).toBeLessThanOrEqual(10);
    expect(waits[1]!.waitMs).toBeGreaterThanOrEqual(10);
    expect(waits[1]!.waitMs).toBeLessThanOrEqual(20);
  });

  it.each([
    ['HTTP 429', () => new Response('', { status: 429 })],
    ['HTTP 502', () => new Response('bad gateway', { status: 502 })],
    ['HTTP 503', () => new Response('unavailable', { status: 503 })],
    ['HTTP 504', () => new Response('timeout', { status: 504 })],
    ['maxlag', () => jsonResponse({ error: { code: 'maxlag', info: 'lagged' } })],
    ['ratelimited', () => jsonResponse({ error: { code: 'ratelimited', info: 'slow down' } })],
  ])('retries %s and then succeeds', async (_name, transient) => {
    fetchMock.mockResolvedValueOnce(transient()).mockResolvedValueOnce(ok());
    expect((await client().searchVideos('ocean')).files).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries temporary network failures (connection reset, DNS) but not cancellation', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(ok());
    expect((await client().searchVideos('ocean')).files).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const ac = new AbortController();
    fetchMock.mockReset();
    fetchMock.mockImplementationOnce(async () => {
      ac.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(client(undefined, { signal: ac.signal }).searchVideos('ocean')).rejects.toMatchObject({ kind: 'cancelled' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('honours a Retry-After header that is longer than the computed backoff', async () => {
    fetchMock.mockResolvedValueOnce(busy({ 'retry-after': '1' })).mockResolvedValueOnce(ok());
    const started = Date.now();
    expect((await client().searchVideos('ocean')).files).toHaveLength(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
  });

  it('gives up after bounded retries, pauses all searches (circuit breaker) and still serves cached answers', async () => {
    const gate = new WikimediaGate();
    const cache = memoryCache();
    fetchMock.mockResolvedValueOnce(ok());
    await client(gate, { cache }).searchVideos('cached phrase');
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => busy());

    const err = await client(gate, { cache })
      .searchVideos('new phrase')
      .catch((e: unknown) => e);
    // 1 request + 4 retries, then a retryable rate_limit that says when to come back.
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(err).toBeInstanceOf(StudioError);
    expect(err).toMatchObject({ kind: 'rate_limit', retryable: true, code: WIKIMEDIA_UNAVAILABLE });
    expect((err as StudioError).retryAfterMs).toBe(60_000);
    expect(isWikimediaUnavailable(err)).toBe(true);
    expect(gate.unavailableMs).toBeGreaterThan(55_000);

    // While paused: no request at all for new phrases (the process-wide gate is shared)…
    fetchMock.mockClear();
    await expect(client(gate, { cache }).searchImages('another phrase')).rejects.toMatchObject({ code: WIKIMEDIA_UNAVAILABLE });
    expect(fetchMock).not.toHaveBeenCalled();
    // …but cached answers are still served.
    const cached = await client(gate, { cache }).searchVideos('cached phrase');
    expect(cached).toMatchObject({ fromCache: true });
    expect(cached.files).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps non-transient errors fatal (bad request, 403)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 'badvalue', info: 'bad' } }));
    await expect(client().searchVideos('ocean')).rejects.toMatchObject({ kind: 'provider' });
    fetchMock.mockResolvedValueOnce(new Response('', { status: 403 }));
    await expect(client().searchVideos('ocean')).rejects.toMatchObject({ kind: 'permission' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Wikimedia backoff (pure)', () => {
  it('is exponential, jittered within the upper half of the window, capped at 60 s, and respects Retry-After', () => {
    expect(wikimediaBackoffMs(0, undefined, 4_000, () => 0)).toBe(2_000);
    expect(wikimediaBackoffMs(0, undefined, 4_000, () => 1)).toBe(4_000);
    expect(wikimediaBackoffMs(1, undefined, 4_000, () => 1)).toBe(8_000);
    expect(wikimediaBackoffMs(3, undefined, 4_000, () => 1)).toBe(32_000);
    expect(wikimediaBackoffMs(10, undefined, 4_000, () => 1)).toBe(60_000);
    expect(wikimediaBackoffMs(10, undefined, 4_000, () => 0)).toBe(30_000);
    expect(wikimediaBackoffMs(0, 45_000, 4_000, () => 0.5)).toBe(45_000);
    expect(wikimediaBackoffMs(3, 1_000, 4_000, () => 0)).toBe(16_000);
    for (let a = 0; a < 8; a++) {
      const v = wikimediaBackoffMs(a, undefined);
      expect(v).toBeGreaterThanOrEqual(Math.min(60_000, 4_000 * 2 ** a) / 2);
      expect(v).toBeLessThanOrEqual(60_000);
    }
  });

  it('a deferred Wikimedia run waits the configured minutes, not the short default backoff', () => {
    const policy = requireNodeDefinition('video.generate').retry;
    expect(policy.maxAttempts).toBe(4);
    const d = decideRetry(new StudioError('rate_limit', 'busy', { code: 'wikimedia_deferred', retryAfterMs: 15 * 60_000 }), 1, policy);
    expect(d).toMatchObject({ retry: true, delayMs: 15 * 60_000 });
    expect(decideRetry(new StudioError('rate_limit', 'busy', { retryAfterMs: 60_000 }), 4, policy).retry).toBe(false);
  });
});

describe('Media credits in the YouTube description', () => {
  const lines = [
    '"Ocean" by Jane, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0), via Wikimedia Commons: https://commons.wikimedia.org/wiki/File:O.webm — modified: trimmed',
  ];

  it('appends a credits block and does not repeat lines already present', () => {
    const out = appendMediaCredits('My video', lines);
    expect(out).toBe(`My video\n\n${MEDIA_CREDITS_HEADER}\n• ${lines[0]}`);
    expect(appendMediaCredits(out, lines)).toBe(out);
    expect(appendMediaCredits('My video', [])).toBe('My video');
  });

  it('shortens the description, never the credits, to stay within 5000 bytes', () => {
    const out = appendMediaCredits('é'.repeat(4000), lines);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(5000);
    expect(out.endsWith(lines[0]!)).toBe(true);
    expect(out).toContain('…');
  });

  it('refuses to drop required attribution when the credits alone are too long', () => {
    expect(() =>
      appendMediaCredits(
        'x',
        Array.from({ length: 40 }, (_, i) => `${'c'.repeat(150)} ${i}`),
      ),
    ).toThrow(/do not fit/);
    // The rendered video's stored description keeps the plain text in that case; the YouTube node reports it.
    expect(withMediaCredits('x', { descriptionCredits: Array.from({ length: 40 }, (_, i) => `${'c'.repeat(150)} ${i}`) })).toBe('x');
    expect(withMediaCredits('x', { descriptionCredits: lines })).toContain(MEDIA_CREDITS_HEADER);
    expect(withMediaCredits('x', undefined)).toBe('x');
  });
});

describe('Video Generation node: Wikimedia provider', () => {
  const def = requireNodeDefinition('video.generate');

  it('is in the provider dropdown with its own fields and needs no credential', () => {
    const field = def.fields.find((f) => f.key === 'provider')!;
    expect(field.options).toContainEqual({ value: 'wikimedia', label: 'Wikimedia Commons (Free Stock Media)' });
    const cfg = def.configSchema.parse({ ...defaultNodeConfig('video.generate'), provider: 'wikimedia' });
    expect(cfg).toMatchObject({ wikimediaAllowImages: true, wikimediaMaxRequests: 30 });
    expect(def.credential?.byConfig?.options.wikimedia).toBeUndefined();
  });

  const wf = (provider: string): WorkflowDefinition => {
    const chain = ['trigger.schedule', 'input.prompt', 'ai.gemini', 'video.generate', 'video.render'];
    return {
      nodes: chain.map((type, i) => ({
        id: `n${i}`,
        type,
        position: { x: i * 300, y: 0 },
        data: { config: { ...defaultNodeConfig(type), ...(type === 'video.generate' ? { provider } : {}) }, credentialId: null },
      })),
      edges: chain.slice(1).map((_, i) => ({ id: `e${i}`, source: `n${i}`, target: `n${i + 1}`, sourceHandle: null, targetHandle: null })),
      settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
    };
  };

  it('blocks real-mode runs until WIKIMEDIA_CONTACT is configured', () => {
    const missing = validateWorkflow(wf('wikimedia'), { demoMode: false, wikimediaContactConfigured: false });
    expect(missing.issues.map((i) => i.code)).toContain('WIKIMEDIA_CONTACT_MISSING');
    const ok = validateWorkflow(wf('wikimedia'), { demoMode: false, wikimediaContactConfigured: true });
    expect(ok.issues.map((i) => i.code)).not.toContain('WIKIMEDIA_CONTACT_MISSING');
    // Demo mode never contacts Wikimedia, so the contact is not needed there.
    const demo = validateWorkflow(wf('wikimedia'), { demoMode: true, wikimediaContactConfigured: false });
    expect(demo.issues.map((i) => i.code)).not.toContain('WIKIMEDIA_CONTACT_MISSING');
  });
});
