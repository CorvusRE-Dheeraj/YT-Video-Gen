import { titleCase } from '../lib/format';
import type { GeneratedVideo } from '../lib/types';

const SOURCE_LABELS: Record<string, string> = {
  wikimedia: 'Wikimedia Commons',
  library: 'Media library',
  local_library: 'Media library',
  pexels: 'Pexels',
  pixabay: 'Pixabay',
  google_video: 'Google AI video',
  demo: 'Demo media',
};

/** Media sources and voice engine recorded by the renderer in `metadata` (read-only display). */
export function videoSources(v: Pick<GeneratedVideo, 'metadata'>): { media: string[]; voice: string | null } {
  const m = v.metadata as { visuals?: { source?: string }[]; voice?: { provider?: string } | null } | null;
  const media = [...new Set((m?.visuals ?? []).map((c) => c.source).filter((s): s is string => !!s))].map(
    (s) => SOURCE_LABELS[s] ?? titleCase(s),
  );
  return { media, voice: m?.voice?.provider ?? null };
}
