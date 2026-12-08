/**
 * Caption timing. Scene boundaries come from measured audio durations
 * (FFprobe) so they are accurate; timing *within* a scene is estimated by
 * distributing the scene duration across caption chunks proportionally to
 * their character count. This is documented as an estimate, not word alignment.
 */

export interface CaptionScene {
  text: string;
  /** Start of the scene within the final video, seconds. */
  start: number;
  duration: number;
}

export interface Cue {
  index: number;
  start: number;
  end: number;
  text: string;
}

/** Split text into caption chunks of at most two lines of `maxChars` characters. */
export function chunkCaptionText(text: string, maxChars: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const candidate = line ? `${line} ${w}` : w;
    if (candidate.length > maxChars && line) {
      lines.push(line);
      line = w;
    } else {
      line = candidate;
    }
    // Break after sentence-ending punctuation to keep captions readable.
    if (/[.!?]$/.test(w) && line.length > maxChars * 0.5) {
      lines.push(line);
      line = '';
    }
  }
  if (line) lines.push(line);
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += 2) {
    chunks.push(lines.slice(i, i + 2).join('\n'));
  }
  return chunks;
}

export function buildCues(scenes: CaptionScene[], maxChars = 42): Cue[] {
  const cues: Cue[] = [];
  for (const scene of scenes) {
    const chunks = chunkCaptionText(scene.text, maxChars);
    const totalChars = chunks.reduce((n, c) => n + c.length, 0) || 1;
    let t = scene.start;
    for (const chunk of chunks) {
      const len = (chunk.length / totalChars) * scene.duration;
      const start = t;
      const end = Math.min(scene.start + scene.duration, t + len);
      cues.push({ index: cues.length + 1, start, end: Math.max(end - 0.05, start + 0.3), text: chunk });
      t += len;
    }
  }
  return cues;
}

function ts(seconds: number, sep: ',' | '.'): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const r = ms % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}${sep}${p(r, 3)}`;
}

/** Strip characters that could be interpreted as markup by subtitle renderers. */
function clean(text: string): string {
  return text.replace(/[<>{}]/g, '').replace(/-->/g, '→');
}

export function toSrt(cues: Cue[]): string {
  return cues.map((c) => `${c.index}\n${ts(c.start, ',')} --> ${ts(c.end, ',')}\n${clean(c.text)}\n`).join('\n');
}

export function toVtt(cues: Cue[]): string {
  return `WEBVTT\n\n${cues.map((c) => `${ts(c.start, '.')} --> ${ts(c.end, '.')}\n${clean(c.text)}\n`).join('\n')}`;
}
