import { describe, expect, it } from 'vitest';
import { defaultNodeConfig, parseNodeConfig, credentialSpecFor, requireNodeDefinition } from '@studio/node-registry';
import {
  type LibraryItem,
  eligibleItems,
  fitFilter,
  libraryOrientationOf,
  libraryStem,
  libraryTokenize,
  normalizeTags,
  relevanceOf,
  sceneKeywords,
  selectLibraryMedia,
  trimWindow,
} from '@studio/provider-adapters';
import { validateWorkflow, type MediaLibrarySummary } from '@studio/workflow-engine';
import type { WorkflowDefinition } from '@studio/shared';

const item = (id: string, over: Partial<LibraryItem> = {}): LibraryItem => ({
  id,
  kind: 'video',
  width: 1920,
  height: 1080,
  durationSeconds: 20,
  title: null,
  description: null,
  category: null,
  tags: [],
  originalName: `${id}.mp4`,
  ...over,
});

const LIBRARY: LibraryItem[] = [
  item('office', { title: 'Team in an office', tags: ['office', 'laptop', 'teamwork', 'meeting'], category: 'business' }),
  item('city', { title: 'City at night', tags: ['city', 'traffic', 'night', 'lights'], category: 'urban' }),
  item('forest', { title: 'Forest', tags: ['forest', 'trees', 'nature', 'sunlight'], category: 'nature' }),
  item('robot', { title: 'Robot arm', tags: ['robot', 'automation', 'factory', 'ai'], category: 'technology' }),
  item('phone-portrait', {
    title: 'Phone scrolling',
    tags: ['phone', 'social media', 'scrolling'],
    width: 1080,
    height: 1920,
    category: 'technology',
  }),
  item('code-photo', {
    kind: 'image',
    durationSeconds: null,
    title: 'Code on screen',
    tags: ['code', 'programming', 'computer'],
    width: 4000,
    height: 2667,
  }),
];

describe('local library text matching', () => {
  it('tokenizes, drops stop words and stems plural/-ing/-ed forms', () => {
    expect(libraryStem('cities')).toBe('city');
    expect(libraryStem('running')).toBe('run');
    expect(libraryStem('robots')).toBe('robot');
    expect(libraryStem('automated')).toBe('automat');
    expect(libraryTokenize('A cinematic shot showing the busy Cities at night, 2024')).toEqual(['busy', 'city', 'night']);
    expect(libraryTokenize('')).toEqual([]);
  });

  it('normalises tags (trim, lower-case, dedupe, comma/semicolon/newline separated, capped)', () => {
    expect(normalizeTags(' City, Night ;city\nNEON  Lights ')).toEqual(['city', 'night', 'neon lights']);
    expect(normalizeTags(Array.from({ length: 50 }, (_, i) => `t${i}`))).toHaveLength(30);
    expect(normalizeTags(undefined)).toEqual([]);
  });

  it('weights the visual prompt above narration and title, and scores relevance 0..1', () => {
    const kw = sceneKeywords(
      { sceneId: 1, visualPrompt: 'robot arm in a factory', narration: 'automation saves time', durationSeconds: 5 },
      'AI at work',
    );
    expect(kw.get('robot')).toBe(3);
    expect(kw.get('automation')).toBe(1);
    expect(kw.get('work')).toBe(0.5);
    const robot = relevanceOf(LIBRARY[3]!, kw);
    const forest = relevanceOf(LIBRARY[2]!, kw);
    expect(robot.relevance).toBeGreaterThan(0.5);
    expect(robot.matched).toEqual(expect.arrayContaining(['robot', 'factory', 'automation']));
    expect(forest.relevance).toBe(0);
  });

  it('classifies orientation', () => {
    expect(libraryOrientationOf(1920, 1080)).toBe('landscape');
    expect(libraryOrientationOf(1080, 1920)).toBe('portrait');
    expect(libraryOrientationOf(1080, 1080)).toBe('square');
  });
});

describe('selectLibraryMedia', () => {
  const scenes = [
    { sceneId: 1, visualPrompt: 'A team meeting around laptops in a bright office', narration: 'Work is changing', durationSeconds: 5 },
    { sceneId: 2, visualPrompt: 'Robotic arm assembling products in a factory', narration: 'Automation helps', durationSeconds: 6 },
    { sceneId: 3, visualPrompt: 'Busy city streets with traffic lights at night', narration: 'Cities never sleep', durationSeconds: 4 },
  ];
  const base = { aspect: '16:9' as const, minShortSide: 1080, allowImages: true, requireMatch: false, seed: 'exec-1' };

  it('picks the item whose tags match each scene description', () => {
    const picks = selectLibraryMedia(LIBRARY, scenes, base);
    expect(picks.map((p) => p.item.id)).toEqual(['office', 'robot', 'city']);
    expect(picks.every((p) => p.reason === 'keyword_match' && p.relevance > 0)).toBe(true);
  });

  it('is deterministic for a seed', () => {
    const a = selectLibraryMedia(LIBRARY, scenes, base).map((p) => p.item.id);
    const b = selectLibraryMedia(LIBRARY, scenes, base).map((p) => p.item.id);
    expect(a).toEqual(b);
  });

  it('prefers portrait footage for 9:16 when relevance is equal', () => {
    const lib = [item('land', { tags: ['phone', 'scrolling'] }), item('port', { tags: ['phone', 'scrolling'], width: 1080, height: 1920 })];
    const s = [{ sceneId: 1, visualPrompt: 'phone scrolling', durationSeconds: 5 }];
    expect(selectLibraryMedia(lib, s, { ...base, aspect: '9:16' })[0]!.item.id).toBe('port');
    expect(selectLibraryMedia(lib, s, { ...base, aspect: '16:9' })[0]!.item.id).toBe('land');
  });

  it('varies footage: avoids reusing an item within one video when another fits', () => {
    const lib = [item('a', { tags: ['ocean', 'waves'] }), item('b', { tags: ['ocean', 'beach'] })];
    const s = [1, 2].map((i) => ({ sceneId: i, visualPrompt: 'ocean waves on a beach', durationSeconds: 5 }));
    const picks = selectLibraryMedia(lib, s, base);
    expect(new Set(picks.map((p) => p.item.id)).size).toBe(2);
  });

  it('avoids items used by recent runs when an equally relevant alternative exists', () => {
    const lib = [item('a', { tags: ['ocean'] }), item('b', { tags: ['ocean'] })];
    const s = [{ sceneId: 1, visualPrompt: 'ocean', durationSeconds: 5 }];
    expect(selectLibraryMedia(lib, s, { ...base, recentlyUsed: new Set(['a']) })[0]!.item.id).toBe('b');
    expect(selectLibraryMedia(lib, s, { ...base, recentlyUsed: new Set(['b']) })[0]!.item.id).toBe('a');
  });

  it('falls back to the best available item, or skips the scene when a match is required', () => {
    const s = [{ sceneId: 9, visualPrompt: 'underwater coral reef with turtles', durationSeconds: 5 }];
    const fallback = selectLibraryMedia(LIBRARY, s, base);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.reason).toBe('best_available');
    expect(fallback[0]!.relevance).toBe(0);
    expect(selectLibraryMedia(LIBRARY, s, { ...base, requireMatch: true })).toEqual([]);
  });

  it('honours category and the photo switch', () => {
    expect(eligibleItems(LIBRARY, { allowImages: false }).some((i) => i.kind === 'image')).toBe(false);
    expect(eligibleItems(LIBRARY, { allowImages: true, category: 'Technology' }).map((i) => i.id)).toEqual(['robot', 'phone-portrait']);
    const picks = selectLibraryMedia(LIBRARY, scenes, { ...base, category: 'nature' });
    expect(picks.every((p) => p.item.id === 'forest')).toBe(true);
    expect(selectLibraryMedia(LIBRARY, scenes, { ...base, category: 'none' })).toEqual([]);
  });
});

describe('trimming and FFmpeg filter', () => {
  it('chooses a seed-dependent window inside long clips and loops short ones', () => {
    const w = trimWindow(60, 10, 'seed-a');
    expect(w.start).toBeGreaterThanOrEqual(0);
    expect(w.start + w.duration).toBeLessThanOrEqual(60);
    expect(w.loops).toBe(false);
    expect(trimWindow(60, 10, 'seed-a')).toEqual(w);
    expect(trimWindow(60, 10, 'seed-b').start).not.toBe(w.start);
    expect(trimWindow(4, 10, 'x')).toEqual({ start: 0, duration: 10, loops: true });
    expect(trimWindow(10, 10, 'x')).toMatchObject({ start: 0, loops: false });
  });

  it('crops and resizes to the exact frame without letterboxing', () => {
    expect(fitFilter(1080, 1920, 30)).toBe(
      'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30,format=yuv420p',
    );
  });
});

describe('Video Generation node: local_library provider', () => {
  it('is a valid provider that needs no credential', () => {
    const def = requireNodeDefinition('video.generate');
    const cfg = { ...defaultNodeConfig('video.generate'), provider: 'local_library' };
    const parsed = parseNodeConfig('video.generate', cfg);
    expect(parsed.success).toBe(true);
    expect(credentialSpecFor(def, cfg)).toBeNull();
    expect(def.fields.find((f) => f.key === 'provider')?.options?.some((o) => o.value === 'local_library')).toBe(true);
  });

  const workflow = (videoConfig: Record<string, unknown>): WorkflowDefinition => {
    const chain = ['trigger.schedule', 'input.prompt', 'ai.gemini', 'video.generate', 'video.render'];
    return {
      nodes: chain.map((type, i) => ({
        id: `n${i}`,
        type,
        position: { x: i * 300, y: 0 },
        data: { config: { ...defaultNodeConfig(type), ...(type === 'video.generate' ? videoConfig : {}) }, credentialId: null },
      })),
      edges: chain.slice(1).map((_, i) => ({ id: `e${i}`, source: `n${i}`, target: `n${i + 1}`, sourceHandle: null, targetHandle: null })),
      settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
    };
  };
  const empty: MediaLibrarySummary = { videos: 0, images: 0, landscape: 0, portrait: 0, square: 0, categories: {} };

  it('fails validation when the library has no usable media (checked before a run starts)', () => {
    const r = validateWorkflow(workflow({ provider: 'local_library' }), { demoMode: true, mediaLibrary: empty });
    expect(r.valid).toBe(false);
    expect(r.issues.find((i) => i.code === 'MEDIA_LIBRARY_EMPTY')?.message).toMatch(/Settings → Media library/);
  });

  it('checks the selected category and the photo switch', () => {
    const lib: MediaLibrarySummary = {
      videos: 0,
      images: 4,
      landscape: 4,
      portrait: 0,
      square: 0,
      categories: { nature: { videos: 0, images: 4 } },
    };
    const ok = validateWorkflow(workflow({ provider: 'local_library' }), { demoMode: false, mediaLibrary: lib });
    expect(ok.issues.filter((i) => i.code.startsWith('MEDIA_LIBRARY'))).toEqual([]);
    const noPhotos = validateWorkflow(workflow({ provider: 'local_library', libraryAllowImages: false }), {
      demoMode: false,
      mediaLibrary: lib,
    });
    expect(noPhotos.issues.find((i) => i.code === 'MEDIA_LIBRARY_EMPTY')?.message).toMatch(/"Also use photos" is off/);
    const wrongCat = validateWorkflow(workflow({ provider: 'local_library', libraryCategory: 'City' }), {
      demoMode: false,
      mediaLibrary: lib,
    });
    expect(wrongCat.issues.find((i) => i.code === 'MEDIA_LIBRARY_EMPTY')?.message).toMatch(/category "city".*Other categories: nature/);
  });

  it('warns (but allows) a very small library and ignores the library for other providers', () => {
    const small: MediaLibrarySummary = { ...empty, videos: 1, landscape: 1 };
    const r = validateWorkflow(workflow({ provider: 'local_library' }), { demoMode: true, mediaLibrary: small });
    expect(r.valid).toBe(true);
    expect(r.issues.some((i) => i.code === 'MEDIA_LIBRARY_SMALL' && i.severity === 'warning')).toBe(true);
    expect(validateWorkflow(workflow({ provider: 'demo' }), { demoMode: true, mediaLibrary: empty }).valid).toBe(true);
  });
});
