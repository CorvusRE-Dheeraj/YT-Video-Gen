import type { z } from 'zod';
import * as defs from './definitions.js';
import type { NodeCategory, NodeDefinition } from './types.js';

export * from './types.js';
export * from './definitions.js';
export * from './studio.js';

/** All node types known to the platform. Add new integrations here (and a backend handler). */
export const NODE_DEFINITIONS: NodeDefinition[] = [
  defs.scheduleTrigger,
  defs.manualTrigger,
  defs.webhookTrigger,
  defs.promptInput,
  defs.gemini,
  defs.videoGeneration,
  defs.voiceover,
  defs.subtitles,
  defs.backgroundMusic,
  defs.videoRender,
  defs.thumbnail,
  defs.approval,
  defs.youtubeUpload,
  defs.videoPublished,
  defs.condition,
  defs.delay,
  defs.setVariables,
  defs.httpRequest,
  defs.notification,
];

const BY_TYPE = new Map(NODE_DEFINITIONS.map((d) => [d.type, d]));

export function getNodeDefinition(type: string): NodeDefinition | undefined {
  return BY_TYPE.get(type);
}

export function requireNodeDefinition(type: string): NodeDefinition {
  const def = BY_TYPE.get(type);
  if (!def) throw new Error(`Unknown node type "${type}"`);
  return def;
}

export function isRegisteredNodeType(type: string): boolean {
  return BY_TYPE.has(type);
}

export function definitionsByCategory(): Record<NodeCategory, NodeDefinition[]> {
  const out = { trigger: [], ai: [], video: [], publishing: [], logic: [], utility: [] } as Record<NodeCategory, NodeDefinition[]>;
  for (const d of NODE_DEFINITIONS) out[d.category].push(d);
  return out;
}

/** Parse a node's config, applying defaults. Returns zod issues on failure. */
export function parseNodeConfig(
  type: string,
  config: unknown,
): { success: true; data: Record<string, unknown> } | { success: false; issues: z.core.$ZodIssue[] } {
  const def = requireNodeDefinition(type);
  const result = def.configSchema.safeParse(config ?? {});
  if (result.success) return { success: true, data: result.data as Record<string, unknown> };
  return { success: false, issues: result.error.issues };
}

/**
 * The retry policy that applies to one configured node: the definition's `retryFromConfig` when it has one
 * (and the config parses), otherwise its static `retry`. Used by the runtime and by recovery after a restart.
 */
export function retryPolicyFor(def: NodeDefinition, config: unknown): NodeDefinition['retry'] {
  if (!def.retryFromConfig) return def.retry;
  const parsed = def.configSchema.safeParse(config ?? {});
  return parsed.success ? def.retryFromConfig(parsed.data as Record<string, unknown>) : def.retry;
}

/** Default config for a node type (every field filled with its schema default). */
export function defaultNodeConfig(type: string): Record<string, unknown> {
  const parsed = parseNodeConfig(type, {});
  return parsed.success ? parsed.data : {};
}
