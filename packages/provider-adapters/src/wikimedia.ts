import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { StudioError, errorKindFromHttpStatus, toStudioError } from '@studio/shared';
import { providerFetch } from './http.js';
import { libraryTokenize } from './local-library.js';
import type { ResponseCache } from './pixabay.js';

/**
 * Wikimedia Commons (free stock videos and images, no API key).
 *
 * Verified on 2026-12-15 against the official documentation and the live API:
 * - Endpoint https://commons.wikimedia.org/w/api.php (MediaWiki Action API), GET for reads.
 *   action=query&generator=search&gsrsearch=…&gsrnamespace=6&gsrlimit=N with
 *   prop=videoinfo (TimedMediaHandler; viprop=…|derivatives lists the transcoded WebM/MOV
 *   renditions with src, type, transcodekey, width, height) or prop=imageinfo
 *   (iiurlwidth=1920 → thumburl/thumbwidth/thumbheight). formatversion=2 returns
 *   query.pages as an array; videoinfo/imageinfo is an array with one object that has
 *   url, descriptionurl, size, width, height, duration (videos), mime, mediatype,
 *   extmetadata. CirrusSearch keywords filetype:video / filetype:bitmap restrict results.
 * - extmetadata values are objects { value, source, hidden? } with HTML-formatted values
 *   (Extension:CommonsMetadata). LicenseShortName (e.g. "CC0", "CC BY-SA 4.0"),
 *   LicenseUrl, UsageTerms, AttributionRequired ("true"/"false"), Copyrighted ("True"/
 *   "False"), Artist (HTML), Credit, Restrictions, NonFree. Values "are currently
 *   unreliable" for multi-licensed files, so anything ambiguous is rejected.
 *   The filter (…extmetadatafilter) is not always honoured for videos: filter client-side.
 * - API:Etiquette / Robot policy (wikitech): a meaningful User-Agent with contact details
 *   is required (generic or missing agents get HTTP 403); unauthenticated clients keep
 *   concurrency at 1 and stay below 5 requests/s; "if your request takes more than 1 second
 *   to serve, please wait 5 seconds before making another request"; respect Retry-After on
 *   429; use maxlag=5 (error code "maxlag" with HTTP 200 and Retry-After); back off on
 *   "ratelimited"; cache responses. Media (upload.wikimedia.org): at most 2 concurrent
 *   downloads and 25 Mbps; prefer thumbnails/transcodes over originals.
 * - Reuse (Commons:Reusing content outside Wikimedia, Commons:Credit line): CC BY needs the
 *   author, the licence (name + link), the source link where practicable, and an indication
 *   of changes. Public domain and CC0 need no attribution, but it is given anyway.
 */

export const WIKIMEDIA_API = 'https://commons.wikimedia.org/w/api.php';
export const WIKIMEDIA_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const WIKIMEDIA_VIDEO_MAX_BYTES = 300 * 1024 * 1024;
export const WIKIMEDIA_IMAGE_MAX_BYTES = 30 * 1024 * 1024;
/** Longest source video considered (long documentaries are slow to download and rarely match a scene). */
export const WIKIMEDIA_MAX_VIDEO_SECONDS = 15 * 60;
const SEARCH_LIMIT = 15;
const MIN_INTERVAL_MS = 500; // ≤ 2 requests/s, well under the 5/s guideline
const SLOW_RESPONSE_MS = 1_000;
const SLOW_PAUSE_MS = 5_000;
const MAXLAG_SECONDS = 5;
const MAX_API_RETRIES = 4;
const DOWNLOAD_BYTES_PER_SECOND = (20 * 1_000_000) / 8; // 20 Mbps, under the 25 Mbps media limit
const DOWNLOAD_CONCURRENCY = 2;
const META_KEYS = [
  'LicenseShortName',
  'LicenseUrl',
  'UsageTerms',
  'AttributionRequired',
  'Artist',
  'Credit',
  'Copyrighted',
  'Restrictions',
  'NonFree',
  'ObjectName',
  'ImageDescription',
  'Categories',
];

export type CommonsOrientation = 'landscape' | 'portrait' | 'square';

export interface CommonsRendition {
  url: string;
  width: number;
  height: number;
  /** MIME type without codec parameters. */
  mime: string;
  /** Transcode key ("720p.vp9.webm") or "original". */
  key: string;
}

export interface CommonsLicense {
  id: 'cc0' | 'public-domain' | 'cc-by';
  /** Display name, e.g. "CC BY 4.0", "CC0", "Public domain". */
  name: string;
  url: string | null;
  attributionRequired: boolean;
}

export interface CommonsFile {
  pageId: number;
  /** "File:Ocean surface waves 06.ogv" */
  title: string;
  descriptionUrl: string;
  mediaType: string;
  mime: string;
  width: number;
  height: number;
  sizeBytes: number;
  durationSeconds: number | null;
  original: CommonsRendition | null;
  derivatives: CommonsRendition[];
  /** Scaled image (iiurlwidth), images only. */
  thumb: CommonsRendition | null;
  meta: {
    licenseShortName: string;
    licenseUrl: string;
    usageTerms: string;
    attributionRequired: boolean | null;
    copyrighted: boolean | null;
    nonFree: boolean;
    restrictions: string;
    artist: string;
    credit: string;
    objectName: string;
    description: string;
    categories: string[];
  };
}

// ---------------------------------------------------------------------------
// Parsing (pure)
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** extmetadata is HTML: turn it into one safe line of plain text (no tags, no angle brackets, no control characters). */
export function htmlToText(html: unknown, max = 300): string {
  if (html === null || html === undefined) return '';
  const s = String(html)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      const k = e.toLowerCase();
      if (k.startsWith('#x')) return safeChar(parseInt(k.slice(2), 16));
      if (k.startsWith('#')) return safeChar(Number(k.slice(1)));
      return ENTITIES[k] ?? m;
    })
    .replace(/[<>]/g, '')
    .split('')
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function safeChar(code: number): string {
  return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
}

function boolish(v: unknown): boolean | null {
  const s = htmlToText(v).toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return null;
}

const baseMime = (t: unknown) =>
  String(t ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();

interface RawInfo {
  url?: string;
  descriptionurl?: string;
  size?: number;
  width?: number;
  height?: number;
  duration?: number;
  mime?: string;
  mediatype?: string;
  thumburl?: string;
  thumbwidth?: number;
  thumbheight?: number;
  extmetadata?: Record<string, { value?: unknown } | undefined>;
  derivatives?: { src?: string; type?: string; transcodekey?: string; width?: number; height?: number }[];
}

/** Parse a formatversion=2 query response (prop=videoinfo or prop=imageinfo). Malformed entries are skipped. */
export function parseCommonsPages(body: unknown): CommonsFile[] {
  const pages = (body as { query?: { pages?: unknown } } | null)?.query?.pages;
  if (!Array.isArray(pages)) return [];
  const out: CommonsFile[] = [];
  for (const p of pages as { pageid?: number; title?: string; index?: number; videoinfo?: RawInfo[]; imageinfo?: RawInfo[] }[]) {
    const info = p?.videoinfo?.[0] ?? p?.imageinfo?.[0];
    if (!info || typeof p.pageid !== 'number' || typeof p.title !== 'string' || !info.url || !info.descriptionurl) continue;
    const m = info.extmetadata ?? {};
    const val = (k: string) => m[k]?.value;
    const width = Number(info.width) || 0;
    const height = Number(info.height) || 0;
    out.push({
      pageId: p.pageid,
      title: p.title,
      descriptionUrl: info.descriptionurl,
      mediaType: String(info.mediatype ?? ''),
      mime: baseMime(info.mime),
      width,
      height,
      sizeBytes: Number(info.size) || 0,
      durationSeconds: typeof info.duration === 'number' && info.duration > 0 ? info.duration : null,
      original: width && height ? { url: info.url, width, height, mime: baseMime(info.mime), key: 'original' } : null,
      derivatives: (info.derivatives ?? [])
        .filter((d) => d?.src && Number(d.width) > 0 && Number(d.height) > 0)
        .map((d) => ({
          url: d.src!,
          width: Number(d.width),
          height: Number(d.height),
          mime: baseMime(d.type),
          key: String(d.transcodekey ?? ''),
        })),
      thumb:
        info.thumburl && Number(info.thumbwidth) > 0 && Number(info.thumbheight) > 0
          ? {
              url: info.thumburl,
              width: Number(info.thumbwidth),
              height: Number(info.thumbheight),
              mime: mimeFromPath(info.thumburl) ?? baseMime(info.mime),
              key: 'thumb',
            }
          : null,
      meta: {
        licenseShortName: htmlToText(val('LicenseShortName'), 80),
        licenseUrl: htmlToText(val('LicenseUrl'), 300),
        usageTerms: htmlToText(val('UsageTerms'), 200),
        attributionRequired: boolish(val('AttributionRequired')),
        copyrighted: boolish(val('Copyrighted')),
        nonFree: boolish(val('NonFree')) === true,
        restrictions: htmlToText(val('Restrictions'), 200),
        artist: htmlToText(val('Artist'), 150),
        credit: htmlToText(val('Credit'), 200),
        objectName: htmlToText(val('ObjectName'), 150),
        description: htmlToText(val('ImageDescription'), 600),
        categories: htmlToText(val('Categories'), 2000)
          .split('|')
          .map((c) => c.trim())
          .filter(Boolean),
      },
    });
  }
  return out;
}

function mimeFromPath(url: string): string | null {
  const ext = /\.([a-z0-9]+)(?:$|\?)/i.exec(new URL(url, 'https://x').pathname)?.[1]?.toLowerCase();
  return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : null;
}

// ---------------------------------------------------------------------------
// Licences (pure)
// ---------------------------------------------------------------------------

/** Share-alike, non-commercial, no-derivatives and copyleft licences are not accepted (yet). */
const INCOMPATIBLE = /\bsa\b|share.?alike|\bnc\b|non.?commercial|\bnd\b|no.?deriv|gfdl|\bgpl\b|\blgpl\b|free art|\bfal\b|\bodbl\b/i;
const INCOMPATIBLE_URL = /creativecommons\.org\/licenses\/[a-z-]*(sa|nc|nd)[a-z-]*\//i;
const MULTI = /[,;|]| and | or /i;
const CC_BY_NAME = /^cc[ -]by[ -](\d(\.\d)?)( [a-z]{2,3})?$/i;
const CC_BY_URL = /^https?:\/\/creativecommons\.org\/licenses\/by\/(\d(\.\d)?)\b/i;
const CC0_NAME = /^cc0( 1\.0)?$/i;
const CC0_URL = /^https?:\/\/creativecommons\.org\/publicdomain\/zero\//i;
const PD_NAME = /^(public domain|pd)( mark)?( \d(\.\d)?)?$|^pd-/i;
const PD_URL = /^https?:\/\/creativecommons\.org\/publicdomain\/mark\//i;

export type LicenseDecision = { ok: true; license: CommonsLicense } | { ok: false; reason: string };

/**
 * Accept only verified public domain, CC0 and CC BY (any version, no additional
 * conditions). Everything unclear — missing, multi-licensed, contradictory, with
 * restrictions, share-alike, non-commercial, no-derivatives — is rejected.
 */
export function classifyLicense(meta: CommonsFile['meta']): LicenseDecision {
  const name = meta.licenseShortName.trim();
  const url = meta.licenseUrl.trim();
  const terms = meta.usageTerms.trim();
  if (meta.nonFree) return { ok: false, reason: 'marked non-free' };
  if (meta.restrictions) return { ok: false, reason: `has additional restrictions (${meta.restrictions})` };
  if (!name && !url) return { ok: false, reason: 'no licence information' };
  if (INCOMPATIBLE.test(name) || INCOMPATIBLE.test(terms) || INCOMPATIBLE_URL.test(url))
    return { ok: false, reason: `licence not accepted (${name || terms || url})` };
  if (MULTI.test(name)) return { ok: false, reason: `multiple or unclear licences (${name})` };

  if (CC0_NAME.test(name) || (!name && CC0_URL.test(url))) {
    if (url && !CC0_URL.test(url)) return { ok: false, reason: `licence name and link disagree (${name}, ${url})` };
    return {
      ok: true,
      license: { id: 'cc0', name: 'CC0 1.0', url: url || 'https://creativecommons.org/publicdomain/zero/1.0/', attributionRequired: false },
    };
  }
  if (PD_NAME.test(name) || (!name && PD_URL.test(url))) {
    if (meta.copyrighted === true) return { ok: false, reason: 'marked public domain but also copyrighted' };
    if (url && !PD_URL.test(url) && !/publicdomain/i.test(url))
      return { ok: false, reason: `licence name and link disagree (${name}, ${url})` };
    return { ok: true, license: { id: 'public-domain', name: 'Public domain', url: url || null, attributionRequired: false } };
  }
  const byName = CC_BY_NAME.exec(name);
  const byUrl = CC_BY_URL.exec(url);
  if (byName || (!name && byUrl)) {
    const version = byName?.[1] ?? byUrl?.[1] ?? '';
    if (byName && byUrl && byName[1] !== byUrl[1]) return { ok: false, reason: `licence name and link disagree (${name}, ${url})` };
    if (byName && url && !byUrl) return { ok: false, reason: `licence name and link disagree (${name}, ${url})` };
    if (!meta.artist && !meta.credit) return { ok: false, reason: 'CC BY without an author to credit' };
    return {
      ok: true,
      license: {
        id: 'cc-by',
        name: `CC BY ${version}`,
        url: byUrl ? url : `https://creativecommons.org/licenses/by/${version}/`,
        attributionRequired: true,
      },
    };
  }
  return { ok: false, reason: `unclear or unsupported licence (${name || url})` };
}

/** Clean display title: "File:Ocean_surface waves 06.ogv" → "Ocean surface waves 06". */
export function commonsDisplayTitle(title: string): string {
  return htmlToText(
    title
      .replace(/^File:/i, '')
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/_/g, ' '),
    120,
  );
}

/**
 * Credit line for the YouTube description and the video's sources, following the
 * Commons credit-line guidance (author, title, licence + link, source link) and
 * CC BY's "indicate if changes were made".
 */
export function commonsCreditLine(file: CommonsFile, license: CommonsLicense, changes: string): string {
  const author = file.meta.artist || file.meta.credit || 'Unknown author';
  const title = commonsDisplayTitle(file.title);
  const lic = license.url ? `${license.name} (${license.url})` : license.name;
  const by = license.id === 'cc-by' || file.meta.artist ? ` by ${author}` : '';
  return `"${title}"${by}, ${lic}, via Wikimedia Commons: ${file.descriptionUrl}${changes ? ` — ${changes}` : ''}`;
}

// ---------------------------------------------------------------------------
// Relevance and selection (pure)
// ---------------------------------------------------------------------------

export function orientationOfSize(width: number, height: number): CommonsOrientation {
  if (width > height * 1.05) return 'landscape';
  if (height > width * 1.05) return 'portrait';
  return 'square';
}

/** Which scene keywords appear in the file's title, description or categories (stemmed). */
export function commonsRelevance(file: CommonsFile, keywords: string[]): { matched: string[]; score: number } {
  const want = [...new Set(keywords.flatMap((k) => libraryTokenize(k)))];
  if (!want.length) return { matched: [], score: 0 };
  const titleWords = new Set(libraryTokenize(commonsDisplayTitle(file.title)));
  const otherWords = new Set([
    ...libraryTokenize(file.meta.objectName),
    ...libraryTokenize(file.meta.description),
    ...libraryTokenize(file.meta.categories.join(' ')),
  ]);
  const matched: string[] = [];
  let score = 0;
  for (const w of want) {
    if (titleWords.has(w)) {
      matched.push(w);
      score += 1;
    } else if (otherWords.has(w)) {
      matched.push(w);
      score += 0.6;
    }
  }
  return { matched, score: score / want.length };
}

const shortSide = (r: { width: number; height: number }) => Math.min(r.width, r.height);
const VIDEO_MIMES = new Set(['video/webm', 'video/mp4', 'video/quicktime', 'video/ogg', 'application/ogg']);
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Best downloadable version of a video: the smallest transcode that meets the target
 * resolution (Wikimedia prefers transcodes over originals), else the original if it
 * meets it and is not too large, else the largest transcode of at least `fallbackShortSide`.
 */
export function pickCommonsVideoRendition(
  file: CommonsFile,
  o: { minShortSide: number; fallbackShortSide: number; maxBytes: number },
): (CommonsRendition & { meetsResolution: boolean }) | null {
  const derivs = file.derivatives.filter((d) => VIDEO_MIMES.has(d.mime)).sort((a, b) => shortSide(a) - shortSide(b));
  const good = derivs.find((d) => shortSide(d) >= o.minShortSide);
  if (good) return { ...good, meetsResolution: true };
  const orig = file.original;
  if (orig && VIDEO_MIMES.has(orig.mime) && shortSide(orig) >= o.minShortSide && file.sizeBytes > 0 && file.sizeBytes <= o.maxBytes)
    return { ...orig, meetsResolution: true };
  const fallback = [...derivs].reverse().find((d) => shortSide(d) >= o.fallbackShortSide);
  if (fallback) return { ...fallback, meetsResolution: false };
  if (orig && VIDEO_MIMES.has(orig.mime) && shortSide(orig) >= o.fallbackShortSide && file.sizeBytes > 0 && file.sizeBytes <= o.maxBytes)
    return { ...orig, meetsResolution: false };
  return null;
}

export interface CommonsChoice {
  file: CommonsFile;
  rendition: CommonsRendition;
  license: CommonsLicense;
  matched: string[];
  relevance: number;
  meetsResolution: boolean;
  orientationMatches: boolean;
}

export interface RankOptions {
  keywords: string[];
  orientation: CommonsOrientation;
  minShortSide: number;
  fallbackShortSide: number;
  sceneSeconds: number;
  /** Page ids already used in this run (strongly avoided). */
  used: Set<number>;
  /** Page ids used by the workflow's recent runs (avoided when possible). */
  recentlyUsed: Set<number>;
  /** Called for each rejected file (licence, relevance, size) so the reason can be logged. */
  onReject?: (file: CommonsFile, reason: string) => void;
}

/** Rank video results: licence-checked, relevant (≥ 1 keyword), playable, preferring resolution, orientation and variety. */
export function rankCommonsVideos(files: CommonsFile[], o: RankOptions): CommonsChoice[] {
  const out: (CommonsChoice & { score: number })[] = [];
  files.forEach((file, index) => {
    if (file.mediaType !== 'VIDEO') return;
    const d = file.durationSeconds ?? 0;
    if (d < 2) return o.onReject?.(file, 'too short');
    if (d > WIKIMEDIA_MAX_VIDEO_SECONDS) return o.onReject?.(file, `too long (${Math.round(d / 60)} min)`);
    const lic = classifyLicense(file.meta);
    if (!lic.ok) return o.onReject?.(file, lic.reason);
    const rel = commonsRelevance(file, o.keywords);
    if (!rel.matched.length) return o.onReject?.(file, 'not relevant to the scene');
    const rendition = pickCommonsVideoRendition(file, {
      minShortSide: o.minShortSide,
      fallbackShortSide: o.fallbackShortSide,
      maxBytes: WIKIMEDIA_VIDEO_MAX_BYTES,
    });
    if (!rendition) return o.onReject?.(file, 'no rendition with enough resolution');
    const orientationMatches = o.orientation === 'square' || orientationOfSize(rendition.width, rendition.height) === o.orientation;
    const score =
      rel.score * 10 +
      (rendition.meetsResolution ? 4 : 0) +
      (orientationMatches ? 3 : 0) +
      (d >= o.sceneSeconds ? 1 : 0) -
      (o.used.has(file.pageId) ? 20 : 0) -
      (o.recentlyUsed.has(file.pageId) ? 4 : 0) -
      index * 0.05;
    const { meetsResolution, ...r } = rendition;
    out.push({
      file,
      rendition: r,
      license: lic.license,
      matched: rel.matched,
      relevance: rel.score,
      meetsResolution,
      orientationMatches,
      score,
    });
  });
  return out.sort((a, b) => b.score - a.score).map(({ score: _s, ...c }) => c);
}

/** Rank image results for the animated-still fallback. Uses the 1920 px scaled version. */
export function rankCommonsImages(files: CommonsFile[], o: RankOptions): CommonsChoice[] {
  const out: (CommonsChoice & { score: number })[] = [];
  files.forEach((file, index) => {
    if (file.mediaType !== 'BITMAP' && file.mediaType !== 'DRAWING') return;
    const r = file.thumb ?? (file.original && IMAGE_MIMES.has(file.original.mime) ? file.original : null);
    if (!r || !IMAGE_MIMES.has(r.mime)) return o.onReject?.(file, `unsupported image type ${file.mime}`);
    if (shortSide(file) < o.fallbackShortSide) return o.onReject?.(file, `too small (${file.width}x${file.height})`);
    const lic = classifyLicense(file.meta);
    if (!lic.ok) return o.onReject?.(file, lic.reason);
    const rel = commonsRelevance(file, o.keywords);
    if (!rel.matched.length) return o.onReject?.(file, 'not relevant to the scene');
    const orientationMatches = o.orientation === 'square' || orientationOfSize(file.width, file.height) === o.orientation;
    const meetsResolution = shortSide(file) >= o.minShortSide;
    const score =
      rel.score * 10 +
      (meetsResolution ? 2 : 0) +
      (orientationMatches ? 3 : 0) -
      (o.used.has(file.pageId) ? 20 : 0) -
      (o.recentlyUsed.has(file.pageId) ? 4 : 0) -
      index * 0.05;
    out.push({
      file,
      rendition: r,
      license: lic.license,
      matched: rel.matched,
      relevance: rel.score,
      meetsResolution,
      orientationMatches,
      score,
    });
  });
  return out.sort((a, b) => b.score - a.score).map(({ score: _s, ...c }) => c);
}

export type StillMotion = 'zoom-in' | 'zoom-out' | 'pan-right' | 'pan-left' | 'pan-up' | 'pan-down';
const MOTIONS: StillMotion[] = ['zoom-in', 'pan-right', 'zoom-out', 'pan-left', 'pan-down', 'pan-up'];

/** Deterministic, varied camera move per scene (so consecutive stills do not all zoom the same way). */
export function stillMotionFor(seed: string): StillMotion {
  const h = createHash('sha256').update(seed).digest();
  return MOTIONS[h[0]! % MOTIONS.length]!;
}

/**
 * FFmpeg filter that animates a still into a W×H clip of `frames` frames: the image is
 * cover-scaled to 2× the frame (smooth sub-pixel motion), then zoompan applies an eased
 * zoom or pan. Output is yuv420p for H.264.
 */
export function stillMotionFilter(motion: StillMotion, width: number, height: number, fps: number, frames: number): string {
  const n = Math.max(2, frames - 1);
  const t = `(on/${n})`;
  const ease = `(0.5-0.5*cos(PI*${t}))`; // smooth start and stop
  const centreX = `(iw-iw/zoom)/2`;
  const centreY = `(ih-ih/zoom)/2`;
  const zp = (z: string, x: string, y: string) => `zoompan=z='${z}':x='${x}':y='${y}':d=${frames}:s=${width}x${height}:fps=${fps}`;
  const move = {
    'zoom-in': zp(`1+0.18*${ease}`, centreX, centreY),
    'zoom-out': zp(`1.18-0.18*${ease}`, centreX, centreY),
    'pan-right': zp('1.15', `(iw-iw/zoom)*${ease}`, centreY),
    'pan-left': zp('1.15', `(iw-iw/zoom)*(1-${ease})`, centreY),
    'pan-down': zp('1.15', centreX, `(ih-ih/zoom)*${ease}`),
    'pan-up': zp('1.15', centreX, `(ih-ih/zoom)*(1-${ease})`),
  }[motion];
  return [
    `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase`,
    `crop=${width * 2}:${height * 2}`,
    'setsar=1',
    move,
    'format=yuv420p',
  ].join(',');
}

// ---------------------------------------------------------------------------
// Request gate (process-wide): serial API requests, Retry-After, slow-response pause
// ---------------------------------------------------------------------------

export class WikimediaGate {
  private tail: Promise<unknown> = Promise.resolve();
  private nextAt = 0;
  private activeDownloads = 0;
  private readonly downloadWaiters: (() => void)[] = [];
  private unavailableUntil = 0;
  private unavailableReason = '';

  constructor(
    private readonly now: () => number = () => Date.now(),
    /** Jitter source (injectable for deterministic tests). */
    readonly random: () => number = Math.random,
  ) {}

  /**
   * Circuit breaker: after repeated "busy" answers, no search request is sent by any client
   * in this process until `ms` have passed (cached answers are still served).
   */
  markUnavailable(ms: number, reason: string): void {
    this.unavailableUntil = Math.max(this.unavailableUntil, this.now() + ms);
    this.unavailableReason = reason;
    this.pause(ms);
  }

  /** Milliseconds left in the current "unavailable" period (0 = available). */
  get unavailableMs(): number {
    return Math.max(0, this.unavailableUntil - this.now());
  }

  get lastUnavailableReason(): string {
    return this.unavailableReason;
  }

  /** Run API requests one at a time, spaced by at least MIN_INTERVAL_MS and any pause set by the server. */
  api<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = async () => {
      const wait = this.nextAt - this.now();
      if (wait > 0) await delay(wait, signal);
      const started = this.now();
      try {
        return await fn();
      } finally {
        const took = this.now() - started;
        this.nextAt = Math.max(this.nextAt, this.now() + (took > SLOW_RESPONSE_MS ? SLOW_PAUSE_MS : MIN_INTERVAL_MS));
      }
    };
    const p = this.tail.then(run, run);
    this.tail = p.catch(() => undefined);
    return p;
  }

  /** Pause all API requests for `ms` (Retry-After, maxlag, ratelimited). */
  pause(ms: number): void {
    this.nextAt = Math.max(this.nextAt, this.now() + ms);
  }

  /** Milliseconds until the next API request may be sent. */
  get waitMs(): number {
    return Math.max(0, this.nextAt - this.now());
  }

  async download<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeDownloads >= DOWNLOAD_CONCURRENCY) await new Promise<void>((r) => this.downloadWaiters.push(r));
    this.activeDownloads++;
    try {
      return await fn();
    } finally {
      this.activeDownloads--;
      this.downloadWaiters.shift()?.();
    }
  }
}

const sharedGate = new WikimediaGate();

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface WikimediaClientOptions {
  /** Identifiable User-Agent with contact details (required by the Wikimedia User-Agent policy). */
  userAgent: string;
  cache?: ResponseCache;
  /** Maximum API requests this client may send (cached answers do not count). */
  maxRequests?: number;
  /** Longest server-requested pause accepted before failing with rate_limit (the node retry waits instead). */
  maxWaitMs?: number;
  signal?: AbortSignal;
  gate?: WikimediaGate;
  /** Download speed cap (bytes/s). */
  bytesPerSecond?: number;
  /** Retries of one API request after transient answers (busy, maxlag, 429/502/503/504, network). Default 4. */
  maxRetries?: number;
  /** First backoff step; doubles per retry up to 60 s, with jitter. Default 4 s. */
  backoffBaseMs?: number;
  /** How long all searches pause after the retries are used up. Default 5 min. */
  cooldownMs?: number;
  /** Called before each backoff wait (for logs and "waiting for provider" status). */
  onWait?: (e: { reason: string; waitMs: number; attempt: number; maxRetries: number }) => void | Promise<void>;
}

/** StudioError code: Wikimedia search stayed busy/unreachable after bounded retries (retryable later). */
export const WIKIMEDIA_UNAVAILABLE = 'wikimedia_unavailable';

/**
 * API error codes that mean "try again later" rather than "your request is wrong".
 * maxlag / ratelimited: API:Etiquette. cirrussearch-too-busy-error: CirrusSearch PoolCounter
 * queue full (observed on Commons 2026-12-15/16, "Search is currently too busy").
 */
export const WIKIMEDIA_TRANSIENT_CODES: ReadonlySet<string> = new Set(['maxlag', 'ratelimited', 'cirrussearch-too-busy-error']);
const TRANSIENT_HTTP = new Set([429, 502, 503, 504]);
const BACKOFF_MAX_MS = 60_000;
const DEFAULT_COOLDOWN_MS = 5 * 60_000;

/**
 * Bounded exponential backoff with jitter: base·2^attempt capped at 60 s, then a random
 * point in the upper half of that window (never immediate). A server Retry-After wins
 * when it is longer.
 */
export function wikimediaBackoffMs(
  attempt: number,
  retryAfterMs: number | undefined,
  baseMs = 4_000,
  random: () => number = Math.random,
): number {
  const exp = Math.min(BACKOFF_MAX_MS, baseMs * 2 ** Math.max(0, attempt));
  const jittered = Math.round(exp / 2 + random() * (exp / 2));
  return Math.max(retryAfterMs ?? 0, jittered);
}

/** True when an error means "Wikimedia is temporarily unavailable" (fall back or defer, do not fail the run). */
export function isWikimediaUnavailable(err: unknown): boolean {
  return err instanceof StudioError && err.code === WIKIMEDIA_UNAVAILABLE;
}

function unavailableError(retryAfterMs: number, reason: string, attempts?: number): StudioError {
  return new StudioError(
    'rate_limit',
    `Wikimedia Commons search is temporarily unavailable (${reason})${attempts ? ` after ${attempts} attempt(s)` : ''}; new searches are paused for ${Math.ceil(retryAfterMs / 60_000)} min`,
    { code: WIKIMEDIA_UNAVAILABLE, retryAfterMs },
  );
}

const KEYWORD_NOISE = new Set([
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
  'showing',
  'shot',
  'shots',
  'scene',
  'video',
  'videos',
  'footage',
  'clip',
  'clips',
  'stock',
  'cinematic',
  'hd',
  '4k',
  'b-roll',
  'broll',
  'closeup',
  'close-up',
  'view',
  'background',
  'beautiful',
  'stunning',
  'dramatic',
  'high',
  'quality',
  'image',
  'photo',
]);

/**
 * Turn a model-written search phrase into a short, plain CirrusSearch query: lower case,
 * no punctuation or search operators, no filler words, at most `maxWords` words.
 * Short plain queries are cheaper for the search cluster and match Commons titles better.
 */
export function simplifySearchKeyword(phrase: string, maxWords = 3): string {
  return phrase
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => w.length > 1 && !KEYWORD_NOISE.has(w))
    .slice(0, maxWords)
    .join(' ');
}

export interface CommonsSearchResult {
  files: CommonsFile[];
  fromCache: boolean;
  capped: boolean;
}

/**
 * Build the User-Agent. Contact details are mandatory: Wikimedia answers anonymous or
 * generic agents with HTTP 403 and asks operators to be reachable.
 */
export function wikimediaUserAgent(contact: string, appVersion = '0.1.0'): string {
  const c = contact
    .replace(/[\r\n()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (c.length < 5 || !/[@.]/.test(c)) {
    throw new StudioError(
      'validation',
      'Wikimedia Commons: set WIKIMEDIA_CONTACT in .env to an email address or website where you can be reached. The Wikimedia User-Agent policy requires contact details and blocks anonymous clients.',
    );
  }
  return `AIWorkflowStudioBot/${appVersion} (${c}) studio-provider-adapters/${appVersion} node/${process.versions.node}`;
}

export class WikimediaClient {
  private sent = 0;
  private readonly gate: WikimediaGate;

  constructor(private readonly opts: WikimediaClientOptions) {
    if (!opts.userAgent) throw new StudioError('validation', 'Wikimedia Commons: a User-Agent is required');
    this.gate = opts.gate ?? sharedGate;
  }

  get requestsSent(): number {
    return this.sent;
  }

  searchVideos(query: string): Promise<CommonsSearchResult> {
    return this.search({
      gsrsearch: `filetype:video ${clampQuery(query)}`,
      prop: 'videoinfo',
      viprop: 'url|size|mime|mediatype|extmetadata|derivatives',
      viextmetadatafilter: META_KEYS.join('|'),
      viextmetadatalanguage: 'en',
    });
  }

  searchImages(query: string, scaledWidth = 1920): Promise<CommonsSearchResult> {
    return this.search({
      gsrsearch: `filetype:bitmap ${clampQuery(query)}`,
      prop: 'imageinfo',
      iiprop: 'url|size|mime|mediatype|extmetadata',
      iiurlwidth: String(scaledWidth),
      iiextmetadatafilter: META_KEYS.join('|'),
      iiextmetadatalanguage: 'en',
    });
  }

  private async search(extra: Record<string, string>): Promise<CommonsSearchResult> {
    const params: Record<string, string> = {
      action: 'query',
      format: 'json',
      formatversion: '2',
      maxlag: String(MAXLAG_SECONDS),
      generator: 'search',
      gsrnamespace: '6',
      gsrlimit: String(SEARCH_LIMIT),
      ...extra,
    };
    const key = cacheKey(params);
    if (this.opts.cache) {
      const hit = await this.opts.cache.get(key);
      if (hit && typeof hit === 'object') return { files: parseCommonsPages(hit), fromCache: true, capped: false };
    }
    if (this.opts.maxRequests !== undefined && this.sent >= this.opts.maxRequests) return { files: [], fromCache: false, capped: true };
    // Circuit breaker: Wikimedia recently stayed busy; do not add load until the pause ends.
    if (this.gate.unavailableMs > 0) throw unavailableError(this.gate.unavailableMs, this.gate.lastUnavailableReason || 'busy');
    const body = await this.request(params);
    // Only the parts we use are cached (small rows; no request details).
    const slim = { query: { pages: (body as { query?: { pages?: unknown } }).query?.pages ?? [] } };
    if (this.opts.cache) await this.opts.cache.set(key, slim, WIKIMEDIA_CACHE_TTL_MS);
    return { files: parseCommonsPages(slim), fromCache: false, capped: false };
  }

  private async request(params: Record<string, string>): Promise<unknown> {
    const url = `${WIKIMEDIA_API}?${new URLSearchParams(params).toString()}`;
    const maxRetries = this.opts.maxRetries ?? MAX_API_RETRIES;
    const maxWaitMs = this.opts.maxWaitMs ?? 60_000;
    for (let attempt = 0; ; attempt++) {
      this.throwIfAborted();
      const pending = this.gate.waitMs;
      if (pending > maxWaitMs) throw unavailableError(pending, 'asked to pause');

      let transient: { reason: string; retryAfterMs?: number } | null = null;
      let res: Response | null = null;
      try {
        res = await this.gate.api(async () => {
          this.sent++;
          return providerFetch(url, {
            provider: 'Wikimedia Commons',
            timeoutMs: 30_000,
            headers: { 'User-Agent': this.opts.userAgent, Accept: 'application/json' },
            ...(this.opts.signal ? { signal: this.opts.signal } : {}),
          });
        }, this.opts.signal);
      } catch (err) {
        const e = toStudioError(err);
        if (e.kind === 'cancelled' || this.opts.signal?.aborted) throw new StudioError('cancelled', 'Wikimedia Commons: cancelled');
        if (e.kind !== 'network' && e.kind !== 'timeout') throw e;
        transient = { reason: e.kind === 'timeout' ? 'request timed out' : 'network error' };
      }

      if (res) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        if (TRANSIENT_HTTP.has(res.status)) {
          await res.body?.cancel().catch(() => undefined);
          transient = { reason: `HTTP ${res.status}`, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
        } else if (res.status === 403) {
          await res.body?.cancel().catch(() => undefined);
          throw new StudioError(
            'permission',
            'Wikimedia Commons refused the request (HTTP 403). Check that WIKIMEDIA_CONTACT is a real email address or website (User-Agent policy).',
            { httpStatus: 403 },
          );
        } else if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          const kind = res.status >= 500 ? 'provider' : errorKindFromHttpStatus(res.status);
          throw new StudioError(kind, `Wikimedia Commons: HTTP ${res.status}`, { httpStatus: res.status });
        } else {
          let body: { error?: { code?: string; info?: string } } & Record<string, unknown>;
          try {
            body = (await res.json()) as typeof body;
          } catch {
            throw new StudioError('provider', 'Wikimedia Commons returned an invalid JSON response');
          }
          const code = body?.error?.code;
          if (code && WIKIMEDIA_TRANSIENT_CODES.has(code)) {
            transient = { reason: code, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
          } else if (code) {
            throw new StudioError('provider', `Wikimedia Commons API error ${code}: ${htmlToText(body.error?.info, 200)}`, { code });
          } else {
            return body;
          }
        }
      }

      // Transient: back off (exponential, jittered, Retry-After respected), or give up and open the circuit.
      const reason = transient!.reason;
      const waitMs = wikimediaBackoffMs(attempt, transient!.retryAfterMs, this.opts.backoffBaseMs, this.gate.random);
      if (attempt >= maxRetries || waitMs > maxWaitMs) {
        const cooldown = Math.max(this.opts.cooldownMs ?? DEFAULT_COOLDOWN_MS, transient!.retryAfterMs ?? 0);
        this.gate.markUnavailable(cooldown, reason);
        throw unavailableError(cooldown, reason, attempt + 1);
      }
      this.gate.pause(waitMs);
      await this.opts.onWait?.({ reason, waitMs, attempt: attempt + 1, maxRetries });
    }
  }

  /**
   * Download one media file. Only https URLs on upload.wikimedia.org (and the thumbnail
   * host) are followed, redirects are checked hop by hop, the content type must match,
   * the size is capped while streaming and the speed stays under the media limit.
   */
  async downloadTo(
    rawUrl: string,
    dest: string,
    o: { kind: 'video' | 'image'; maxBytes: number },
  ): Promise<{ bytes: number; contentType: string }> {
    return this.gate.download(async () => {
      let url = assertWikimediaMediaUrl(rawUrl);
      for (let hop = 0; hop <= 3; hop++) {
        this.throwIfAborted();
        const res = await providerFetch(url.href, {
          provider: 'Wikimedia Commons',
          timeoutMs: 10 * 60_000,
          redirect: 'manual',
          headers: { 'User-Agent': this.opts.userAgent },
          ...(this.opts.signal ? { signal: this.opts.signal } : {}),
        });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => undefined);
          if (!location) throw new StudioError('provider', 'Wikimedia Commons: redirect without a location');
          url = assertWikimediaMediaUrl(new URL(location, url).href);
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          if (res.status === 429) {
            const ms = parseRetryAfterMs(res.headers.get('retry-after')) ?? 30_000;
            throw new StudioError('rate_limit', 'Wikimedia Commons: download rate limited (HTTP 429)', {
              httpStatus: 429,
              retryAfterMs: ms,
            });
          }
          if ([403, 404, 410].includes(res.status))
            throw new StudioError('not_found', `Wikimedia Commons: media file not available (HTTP ${res.status})`, {
              httpStatus: res.status,
            });
          throw new StudioError(
            res.status >= 500 ? 'provider' : errorKindFromHttpStatus(res.status),
            `Wikimedia Commons: download failed (HTTP ${res.status})`,
            {
              httpStatus: res.status,
            },
          );
        }
        const contentType = baseMime(res.headers.get('content-type'));
        const allowed = o.kind === 'video' ? VIDEO_MIMES : IMAGE_MIMES;
        if (!allowed.has(contentType)) {
          await res.body?.cancel().catch(() => undefined);
          throw new StudioError('validation', `Wikimedia Commons: unexpected content type "${contentType || 'none'}" for a ${o.kind}`);
        }
        const declared = Number(res.headers.get('content-length') ?? 0);
        if (declared > o.maxBytes) {
          await res.body?.cancel().catch(() => undefined);
          throw new StudioError('validation', `Wikimedia Commons: file is too large (${Math.round(declared / 1e6)} MB)`);
        }
        if (!res.body) throw new StudioError('provider', 'Wikimedia Commons: empty download');
        let bytes = 0;
        const started = Date.now();
        const rate = this.opts.bytesPerSecond ?? DOWNLOAD_BYTES_PER_SECOND;
        const signal = this.opts.signal;
        const limit = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            bytes += chunk.length;
            if (bytes > o.maxBytes)
              return cb(new StudioError('validation', `Wikimedia Commons: file exceeds ${Math.round(o.maxBytes / 1e6)} MB`));
            const ahead = (bytes / rate) * 1000 - (Date.now() - started);
            if (ahead > 20) setTimeout(() => cb(null, chunk), ahead);
            else cb(null, chunk);
          },
        });
        try {
          await pipeline(
            Readable.fromWeb(res.body as unknown as NodeReadableStream<Uint8Array>),
            limit,
            createWriteStream(dest),
            ...(signal ? [{ signal }] : []),
          );
        } catch (err) {
          await rm(dest, { force: true });
          if (err instanceof StudioError) throw err;
          if (signal?.aborted) throw new StudioError('cancelled', 'Wikimedia Commons: download cancelled');
          throw new StudioError('network', `Wikimedia Commons: download interrupted (${toStudioError(err).message})`);
        }
        if (bytes === 0) throw new StudioError('provider', 'Wikimedia Commons: empty download');
        return { bytes, contentType };
      }
      throw new StudioError('validation', 'Wikimedia Commons: too many redirects');
    });
  }

  private throwIfAborted(): void {
    if (this.opts.signal?.aborted) throw new StudioError('cancelled', 'Wikimedia Commons: cancelled');
  }
}

/** Media may only come from Wikimedia's upload/thumbnail hosts over https. */
export function assertWikimediaMediaUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new StudioError('validation', 'Wikimedia Commons: invalid media URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !/^(upload|thumb)\.wikimedia\.org$/i.test(url.hostname)) {
    throw new StudioError('validation', `Wikimedia Commons: refusing to download from ${url.protocol}//${url.hostname}`);
  }
  return url;
}

/** Retry-After as seconds or an HTTP date. */
export function parseRetryAfterMs(v: string | null, now = Date.now()): number | undefined {
  if (!v) return undefined;
  const s = Number(v);
  if (Number.isFinite(s) && s >= 0) return Math.round(s * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - now) : undefined;
}

function cacheKey(params: Record<string, string>): string {
  const sorted = Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(new URLSearchParams(sorted).toString()).digest('hex');
}

function clampQuery(q: string): string {
  const s = q.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length <= 120 ? s : s.slice(0, 120).replace(/\s+\S*$/, '');
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StudioError('cancelled', 'Wikimedia Commons: cancelled'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new StudioError('cancelled', 'Wikimedia Commons: cancelled while waiting for the rate limit'));
      },
      { once: true },
    );
  });
}
