import { z } from 'zod';
import { OVERLAP_POLICIES } from './enums.js';

/** Node ids are used in job ids, file names and expressions — keep them conservative. */
export const nodeIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Node id may only contain letters, digits, "_" and "-"');

export const workflowNodeSchema = z.object({
  id: nodeIdSchema,
  type: z.string().min(1).max(64),
  position: z.object({ x: z.number().finite(), y: z.number().finite() }),
  data: z.object({
    label: z.string().max(120).optional(),
    config: z.record(z.string(), z.unknown()).default({}),
    credentialId: z.string().max(64).nullable().optional(),
    disabled: z.boolean().optional(),
    notes: z.string().max(2000).optional(),
  }),
});
export type WorkflowNode = z.infer<typeof workflowNodeSchema>;

export const workflowEdgeSchema = z.object({
  id: z.string().min(1).max(160),
  source: nodeIdSchema,
  target: nodeIdSchema,
  sourceHandle: z.string().max(32).nullable().optional(),
  targetHandle: z.string().max(32).nullable().optional(),
});
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>;

export const workflowSettingsSchema = z.object({
  /** What happens when a scheduled run fires while a previous run of the same workflow is active. */
  overlapPolicy: z.enum(OVERLAP_POLICIES).default('skip'),
  timezone: z.string().max(64).default('UTC'),
  /** Optional per-execution cost ceiling (USD, estimated). Overrides the global setting if lower. */
  maxCostPerExecution: z.number().nonnegative().nullable().default(null),
  /** Maximum wall-clock time for a single execution, minutes. */
  executionTimeoutMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(120),
});
export type WorkflowSettings = z.infer<typeof workflowSettingsSchema>;

export const workflowDefinitionSchema = z.object({
  nodes: z.array(workflowNodeSchema).max(200),
  edges: z.array(workflowEdgeSchema).max(500),
  settings: workflowSettingsSchema.default({
    overlapPolicy: 'skip',
    timezone: 'UTC',
    maxCostPerExecution: null,
    executionTimeoutMinutes: 120,
  }),
});
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;

/** Portable export format. Never contains credential secrets — only credential ids are stripped too. */
export const workflowExportSchema = z.object({
  format: z.literal('ai-workflow-studio/workflow'),
  version: z.literal(1),
  exportedAt: z.string(),
  workflow: z.object({
    name: z.string().min(1).max(120),
    description: z.string().max(2000).nullable().optional(),
    definition: workflowDefinitionSchema,
  }),
});
export type WorkflowExport = z.infer<typeof workflowExportSchema>;

export interface ValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  /** Topological order of executable nodes (only present when there are no structural errors). */
  order?: string[];
  triggerNodeId?: string;
}
