/**
 * Safe template resolution. Supports `{{name}}` and dotted paths such as
 * `{{content.title}}` or `{{content.tags.0}}`. There is no expression
 * evaluation: values are looked up by path only, so workflow configuration
 * can never execute code.
 */

const TEMPLATE_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

export const BUILT_IN_PROMPT_VARIABLES = [
  'topic',
  'date',
  'brand_name',
  'target_audience',
  'video_duration',
  'language',
  'call_to_action',
  'tone',
  'video_format',
  'website',
] as const;

/** Return every variable/path referenced in a template, de-duplicated, in order of appearance. */
export function extractVariables(template: string): string[] {
  const found: string[] = [];
  for (const match of template.matchAll(TEMPLATE_RE)) {
    const name = match[1];
    if (name && !found.includes(name)) found.push(name);
  }
  return found;
}

/** Look up a dotted path on an object without touching the prototype chain. */
export function getPath(source: unknown, path: string): unknown {
  let current: unknown = source;
  for (const segment of path.split('.')) {
    if (FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
    } else if (typeof current === 'object') {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function stringify(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every((v) => typeof v !== 'object')) return value.join(', ');
  return JSON.stringify(value);
}

export interface ResolveResult {
  text: string;
  missing: string[];
}

/** Replace `{{var}}` placeholders. Unknown variables are reported in `missing` and left intact. */
export function resolveTemplate(template: string, context: unknown): ResolveResult {
  const missing: string[] = [];
  const text = template.replace(TEMPLATE_RE, (whole, path: string) => {
    const value = getPath(context, path);
    if (value === undefined) {
      if (!missing.includes(path)) missing.push(path);
      return whole;
    }
    return stringify(value);
  });
  return { text, missing };
}

/**
 * Recursively resolve templates inside a configuration object (strings only).
 * If a string is exactly one placeholder, the raw value (e.g. an array) is kept.
 */
export function resolveDeep<T>(value: T, context: unknown, missing: string[] = []): T {
  if (typeof value === 'string') {
    const single = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\s*\}\}$/.exec(value);
    if (single?.[1]) {
      const raw = getPath(context, single[1]);
      if (raw === undefined) {
        if (!missing.includes(single[1])) missing.push(single[1]);
        return value;
      }
      return raw as T;
    }
    const r = resolveTemplate(value, context);
    for (const m of r.missing) if (!missing.includes(m)) missing.push(m);
    return r.text as T;
  }
  if (Array.isArray(value)) return value.map((v) => resolveDeep(v, context, missing)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_SEGMENTS.has(k)) continue;
      out[k] = resolveDeep(v, context, missing);
    }
    return out as T;
  }
  return value;
}
