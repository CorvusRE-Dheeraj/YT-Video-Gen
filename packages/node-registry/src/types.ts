import type { z } from 'zod';
import type { CredentialProvider } from '@studio/shared';

export const NODE_CATEGORIES = ['trigger', 'ai', 'video', 'publishing', 'logic', 'utility'] as const;
export type NodeCategory = (typeof NODE_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<NodeCategory, string> = {
  trigger: 'Triggers',
  ai: 'AI',
  video: 'Video & Audio',
  publishing: 'Publishing',
  logic: 'Logic',
  utility: 'Utility',
};

/** Queue a node runs on. Separate queues let rendering/uploads scale independently. */
export const NODE_QUEUES = ['workflow', 'ai', 'video', 'render', 'upload'] as const;
export type NodeQueue = (typeof NODE_QUEUES)[number];

export type FieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'select'
  | 'boolean'
  | 'tags'
  | 'json'
  | 'cron'
  | 'timezone'
  | 'datetime'
  | 'prompt-template'
  | 'media-asset'
  | 'color'
  /** Select of installed Piper voices (options are loaded from the API). */
  | 'piper-voice'
  /** Select of a Gemini model: the documented options plus models discovered for the selected API key. */
  | 'gemini-model'
  /** Ordered checklist of Gemini fallback models (verified free-tier models only). */
  | 'gemini-fallback-models';

export interface NodeField {
  key: string;
  label: string;
  type: FieldType;
  group?: 'main' | 'input' | 'output' | 'advanced';
  help?: string;
  placeholder?: string;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  /** Field is only shown when another config key has one of the given values. */
  showIf?: { key: string; equals: (string | number | boolean)[] };
  /** Supports {{variable}} templates resolved against the node input at run time. */
  templated?: boolean;
  mediaKind?: 'audio' | 'image';
}

export interface RetryPolicyConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface NodeOutputHandle {
  id: string;
  label: string;
}

export interface NodeDefinition<TConfig extends z.ZodTypeAny = z.ZodTypeAny> {
  type: string;
  version: number;
  displayName: string;
  description: string;
  category: NodeCategory;
  /** lucide-react icon name rendered by the web app. */
  icon: string;
  isTrigger: boolean;
  /** Triggers have no input handle; every other node has exactly one. */
  hasInput: boolean;
  outputs: NodeOutputHandle[];
  configSchema: TConfig;
  fields: NodeField[];
  credential?: {
    /** Credential providers accepted by this node (first is the primary one). */
    providers: CredentialProvider[];
    /** Required when running against real providers (not in demo mode). */
    requiredInRealMode: boolean;
    label: string;
    /**
     * Optional: the accepted credential depends on a config value (e.g. the Video
     * Generation provider). Values not listed need no credential.
     */
    byConfig?: {
      key: string;
      options: Record<string, { providers: CredentialProvider[]; label: string }>;
    };
  };
  /** Keys this node adds to the data object passed downstream. */
  provides: string[];
  /** Keys that must be provided by some upstream node. */
  requires: string[];
  queue: NodeQueue;
  timeoutMs: number;
  retry: RetryPolicyConfig;
  /**
   * Optional: the retry policy depends on the node's configuration (e.g. the Gemini node's
   * "Quick retries" and "Maximum waiting time"). Receives the parsed config; `retry` is the fallback.
   */
  retryFromConfig?: (config: Record<string, unknown>) => RetryPolicyConfig;
  /** Calls a paid external API in real mode — subject to budget checks. */
  billable: boolean;
  /** Allows only one instance per workflow. */
  singleton?: boolean;
}

export type NodeConfig<T extends NodeDefinition> = z.infer<T['configSchema']>;

export interface CredentialSpec {
  providers: CredentialProvider[];
  label: string;
  /** A credential must be selected when running against real providers. */
  requiredInRealMode: boolean;
}

/**
 * The credential a node needs for its current configuration, or null when the
 * configuration needs none (e.g. the local demo renderer). Shared by the editor
 * and workflow validation so both apply the same rule.
 */
export function credentialSpecFor(def: NodeDefinition, config: Record<string, unknown> | undefined): CredentialSpec | null {
  const c = def.credential;
  if (!c) return null;
  if (c.byConfig) {
    const value = config?.[c.byConfig.key];
    const option = typeof value === 'string' ? c.byConfig.options[value] : undefined;
    return option ? { providers: option.providers, label: option.label, requiredInRealMode: true } : null;
  }
  return { providers: c.providers, label: c.label, requiredInRealMode: c.requiredInRealMode };
}
