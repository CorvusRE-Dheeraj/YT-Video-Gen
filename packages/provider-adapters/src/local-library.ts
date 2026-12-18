import { createHash } from 'node:crypto';

/**
 * Local Stock Media Library: pure helpers that match the user's own licensed
 * uploads (MP4 videos and photos) to scene descriptions written by Gemini.
 * No network access happens here or anywhere in this provider.
 */

export const LIBRARY_VIDEO_MAX_BYTES = 1024 * 1024 * 1024; // 1 GB
export const LIBRARY_IMAGE_MAX_BYTES = 40 * 1024 * 1024;
export const LIBRARY_MIN_SHORT_SIDE = 240;
export const LIBRARY_MIN_VIDEO_SECONDS = 1;
export const LIBRARY_MAX_VIDEO_SECONDS = 30 * 60;
export const LIBRARY_MAX_TAGS = 30;

export type LibraryOrientation = 'landscape' | 'portrait' | 'square';
export type TargetAspect = '16:9' | '9:16' | '1:1';

export interface LibraryItem {
  id: string;
  kind: 'video' | 'image';
  width: number;
  height: number;
  durationSeconds: number | null;
  title: string | null;
  description: string | null;
  category: string | null;
  tags: string[];
  originalName: string | null;
}

export interface LibraryScene {
  sceneId: number;
  visualPrompt: string;
  narration?: string;
  durationSeconds: number;
}

export interface LibraryMatch {
  sceneId: number;
  item: LibraryItem;
  /** 0..1 share of the scene's weighted keywords found in the item's metadata. */
  relevance: number;
  matchedTerms: string[];
  /** Why this item was chosen (for logs). */
  reason: 'keyword_match' | 'best_available';
}

const STOP_WORDS = new Set(
  (
    'a an the of and or with in on at for to from by into onto over under about as is are was were be been being this that these those ' +
    'it its their there here then than so very just also some any each every more most other such only own same can will would should ' +
    'could may might must shall do does did doing have has had having not no nor too up down out off again further once ' +
    'showing shows show shot shots scene scenes video videos clip clips footage image images photo photos picture camera view ' +
    'clean motion graphic graphics illustrating illustrates illustration close closeup wide angle background foreground slow ' +
    'smooth cinematic style looking looks look features featuring using use used visual visuals overlay text'
  ).split(/\s+/),
);

/** Very small English stemmer: enough to match "cities"/"city", "running"/"run", "cars"/"car". */
export function libraryStem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(ches|shes|sses|xes|zes)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ing')) {
    w = w.slice(0, -3);
    if (/([b-df-hj-np-tv-z])\1$/.test(w)) w = w.slice(0, -1);
  } else if (w.length > 4 && w.endsWith('ed')) {
    w = w.slice(0, -2);
    if (/([b-df-hj-np-tv-z])\1$/.test(w)) w = w.slice(0, -1);
  }
  return w;
}

/** Lower-case, split on non-letters, drop stop words and very short tokens, then stem. */
export function libraryTokenize(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOP_WORDS.has(t) && !/^\d+$/.test(t))
    .map(libraryStem);
}

/** Normalise free-form tags: trim, lower-case, collapse spaces, dedupe, cap count and length. */
export function normalizeTags(input: string[] | string | null | undefined): string[] {
  const raw = Array.isArray(input) ? input : (input ?? '').split(/[,;\n]/);
  const out: string[] = [];
  for (const t of raw) {
    const v = t.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 40);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= LIBRARY_MAX_TAGS) break;
  }
  return out;
}

export function libraryOrientationOf(width: number, height: number): LibraryOrientation {
  if (!width || !height) return 'landscape';
  const r = width / height;
  if (r > 1.1) return 'landscape';
  if (r < 0.9) return 'portrait';
  return 'square';
}

export function orientationForAspect(aspect: TargetAspect): LibraryOrientation {
  return aspect === '9:16' ? 'portrait' : aspect === '1:1' ? 'square' : 'landscape';
}

/** Weighted keywords for one scene: the visual description matters most, then narration, then the video title. */
export function sceneKeywords(scene: LibraryScene, title = '', extra = ''): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (text: string | undefined, w: number) => {
    for (const t of new Set(libraryTokenize(text))) weights.set(t, Math.max(weights.get(t) ?? 0, w));
  };
  add(title, 0.5);
  add(scene.narration, 1);
  add(extra, 2);
  add(scene.visualPrompt, 3);
  return weights;
}

/** Metadata tokens per field with weights (tags are curated by the user, so they count most). */
function itemTokens(item: LibraryItem): Map<string, number> {
  const m = new Map<string, number>();
  const add = (text: string | null | undefined, w: number) => {
    for (const t of libraryTokenize(text)) m.set(t, Math.max(m.get(t) ?? 0, w));
  };
  add(item.originalName?.replace(/\.[a-z0-9]+$/i, ''), 0.5);
  add(item.description, 0.8);
  add(item.title, 1);
  add(item.category, 1);
  for (const tag of item.tags) add(tag, 1.2);
  return m;
}

/** Relevance of an item for a scene: weighted share of scene keywords present in the item's metadata. */
export function relevanceOf(item: LibraryItem, keywords: Map<string, number>): { relevance: number; matched: string[] } {
  const tokens = itemTokens(item);
  let total = 0;
  let hit = 0;
  const matched: string[] = [];
  for (const [k, w] of keywords) {
    total += w;
    const f = tokens.get(k);
    if (f) {
      hit += w * Math.min(1, f);
      matched.push(k);
    }
  }
  return { relevance: total ? Math.min(1, hit / total) : 0, matched };
}

function seededFraction(...parts: (string | number)[]): number {
  const h = createHash('sha256').update(parts.join('|')).digest();
  return h.readUInt32BE(0) / 0x1_0000_0000;
}

export interface SelectOptions {
  aspect: TargetAspect;
  /** Prefer media whose short side is at least this many pixels (1080 for Full HD). */
  minShortSide: number;
  allowImages: boolean;
  /** Restrict to one category (case-insensitive); empty = whole library. */
  category?: string;
  /** Fail a scene that has no keyword match instead of using the best available item. */
  requireMatch: boolean;
  /** Varies tie-breaks and trim points between runs (e.g. the execution id). */
  seed: string;
  /** Items used by recent runs of the same workflow: avoided when an equally good alternative exists. */
  recentlyUsed?: ReadonlySet<string>;
  /** Extra keywords applied to every scene (e.g. the node's "Extra keywords" setting). */
  extraKeywords?: string;
  title?: string;
}

/** Items usable under the options (kind and category filters). */
export function eligibleItems(items: LibraryItem[], opts: Pick<SelectOptions, 'allowImages' | 'category'>): LibraryItem[] {
  const cat = opts.category?.trim().toLowerCase();
  return items.filter((i) => (opts.allowImages || i.kind === 'video') && (!cat || (i.category ?? '').trim().toLowerCase() === cat));
}

/**
 * Pick one library item per scene. Ranking: keyword relevance first, then
 * orientation fit, resolution, video over still, enough duration; items already
 * used in this video (and, more mildly, in recent runs) are penalised so
 * consecutive scheduled videos do not look identical. Deterministic for a seed.
 */
export function selectLibraryMedia(items: LibraryItem[], scenes: LibraryScene[], opts: SelectOptions): LibraryMatch[] {
  const pool = eligibleItems(items, opts);
  if (!pool.length) return [];
  const target = orientationForAspect(opts.aspect);
  const usedNow = new Map<string, number>();
  const out: LibraryMatch[] = [];
  for (const scene of scenes) {
    const keywords = sceneKeywords(scene, opts.title ?? '', opts.extraKeywords ?? '');
    let best: { item: LibraryItem; score: number; relevance: number; matched: string[] } | null = null;
    for (const item of pool) {
      const { relevance, matched } = relevanceOf(item, keywords);
      const o = libraryOrientationOf(item.width, item.height);
      const orientationFit = o === target ? 1 : target === 'square' || o === 'square' ? 0.6 : 0.25;
      const shortSide = Math.min(item.width, item.height);
      const resolutionFit = shortSide >= opts.minShortSide ? 1 : Math.max(0, shortSide / opts.minShortSide);
      const kindFit = item.kind === 'video' ? 1 : 0.5;
      const durationFit =
        item.kind === 'video' && item.durationSeconds ? Math.min(1, item.durationSeconds / Math.max(1, scene.durationSeconds)) : 0.5;
      const reuse = usedNow.get(item.id) ?? 0;
      const variety = (reuse ? -0.6 * reuse : 0) + (opts.recentlyUsed?.has(item.id) ? -0.12 : 0);
      const score =
        relevance * 3 +
        orientationFit * 0.6 +
        resolutionFit * 0.3 +
        kindFit * 0.25 +
        durationFit * 0.15 +
        variety +
        seededFraction(opts.seed, scene.sceneId, item.id) * 0.05;
      if (!best || score > best.score) best = { item, score, relevance, matched };
    }
    if (!best) continue;
    const matched = best.relevance > 0;
    if (!matched && opts.requireMatch) continue;
    usedNow.set(best.item.id, (usedNow.get(best.item.id) ?? 0) + 1);
    out.push({
      sceneId: scene.sceneId,
      item: best.item,
      relevance: Math.round(best.relevance * 100) / 100,
      matchedTerms: best.matched,
      reason: matched ? 'keyword_match' : 'best_available',
    });
  }
  return out;
}

/**
 * Segment of a library video to use for a scene: `wanted` seconds (scene length
 * plus headroom for narration timing) starting at a seed-dependent offset, so
 * the same long clip shows different moments in different runs.
 */
export function trimWindow(itemSeconds: number, wantedSeconds: number, seed: string): { start: number; duration: number; loops: boolean } {
  const wanted = Math.max(0.5, wantedSeconds);
  if (!(itemSeconds > 0) || itemSeconds <= wanted + 0.05)
    return { start: 0, duration: wanted, loops: itemSeconds > 0 && itemSeconds < wanted };
  const room = itemSeconds - wanted;
  const start = Math.round(room * seededFraction(seed, 'trim') * 100) / 100;
  return { start, duration: wanted, loops: false };
}

/** FFmpeg filter that crops/resizes any input to exactly width x height (centre crop, no letterboxing). */
export function fitFilter(width: number, height: number, fps: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,fps=${fps},format=yuv420p`;
}
