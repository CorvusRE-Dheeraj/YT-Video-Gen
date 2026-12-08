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
  | 'color';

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
  };
  /** Keys this node adds to the data object passed downstream. */
  provides: string[];
  /** Keys that must be provided by some upstream node. */
  requires: string[];
  queue: NodeQueue;
  timeoutMs: number;
  retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
  /** Calls a paid external API in real mode — subject to budget checks. */
  billable: boolean;
  /** Allows only one instance per workflow. */
  singleton?: boolean;
}

export type NodeConfig<T extends NodeDefinition> = z.infer<T['configSchema']>;
