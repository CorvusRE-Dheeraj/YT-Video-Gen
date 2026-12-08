import type { Workflow } from '@prisma/client';
import { getNodeDefinition } from '@studio/node-registry';
import {
  StudioError,
  type ValidationResult,
  type WorkflowDefinition,
  type WorkflowExport,
  workflowDefinitionSchema,
  workflowSettingsSchema,
} from '@studio/shared';
import { nextRunTimes, validateWorkflow } from '@studio/workflow-engine';
import type { AppContext } from '../context.js';
import { json } from '../lib/prisma.js';
import { scheduleNodeOf, specForNode, syncSchedule } from '../scheduler/scheduler.js';
import { getMode } from './system-config.js';
import { ensureVersion } from './workflow-versions.js';

export function definitionOfWorkflow(w: Pick<Workflow, 'nodes' | 'edges' | 'settings'>): WorkflowDefinition {
  return {
    nodes: (w.nodes ?? []) as WorkflowDefinition['nodes'],
    edges: (w.edges ?? []) as WorkflowDefinition['edges'],
    settings: workflowSettingsSchema.parse(w.settings ?? {}),
  };
}

export async function loadWorkflow(app: AppContext, id: string, scope: { ownerId?: string }): Promise<Workflow> {
  const wf = await app.prisma.workflow.findFirst({ where: { id, ...scope, status: { not: 'ARCHIVED' } } });
  if (!wf) throw new StudioError('not_found', 'Workflow not found');
  return wf;
}

export async function validateForOwner(app: AppContext, def: unknown, ownerId: string): Promise<ValidationResult> {
  const mode = await getMode(app);
  const creds = await app.prisma.credential.findMany({ where: { ownerId }, select: { id: true, provider: true } });
  return validateWorkflow(def, { demoMode: mode.demoMode, credentials: new Map(creds.map((c) => [c.id, c.provider])) });
}

/** Activate: snapshot the draft, mark ACTIVE and register the schedule. */
export async function activateWorkflow(app: AppContext, wf: Workflow): Promise<{ workflow: Workflow; validation: ValidationResult }> {
  const validation = await validateForOwner(app, definitionOfWorkflow(wf), wf.ownerId);
  if (!validation.valid) {
    throw new StudioError('validation', 'Fix validation errors before activating', { details: validation.issues });
  }
  const version = await ensureVersion(app.prisma, wf);
  const workflow = await app.prisma.workflow.update({ where: { id: wf.id }, data: { status: 'ACTIVE', activeVersionId: version.id } });
  await syncSchedule(app, wf.id);
  return { workflow, validation };
}

export async function deactivateWorkflow(app: AppContext, wf: Workflow): Promise<Workflow> {
  const workflow = await app.prisma.workflow.update({ where: { id: wf.id }, data: { status: 'INACTIVE' } });
  await syncSchedule(app, wf.id);
  return workflow;
}

/**
 * Save the draft. When the workflow is active and the new draft is valid, the
 * active version (and schedule) follow the edit; if invalid, the previous
 * active version keeps running and the caller is told so.
 */
export async function saveWorkflow(
  app: AppContext,
  wf: Workflow,
  patch: { name?: string; description?: string | null; definition?: WorkflowDefinition },
): Promise<{ workflow: Workflow; validation: ValidationResult; activeVersionUpdated: boolean }> {
  let workflow = await app.prisma.workflow.update({
    where: { id: wf.id },
    data: {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.definition
        ? { nodes: json(patch.definition.nodes), edges: json(patch.definition.edges), settings: json(patch.definition.settings) }
        : {}),
    },
  });
  const validation = await validateForOwner(app, definitionOfWorkflow(workflow), workflow.ownerId);
  let activeVersionUpdated = false;
  if (workflow.status === 'ACTIVE' && validation.valid && patch.definition) {
    const version = await ensureVersion(app.prisma, workflow);
    if (version.id !== workflow.activeVersionId) {
      workflow = await app.prisma.workflow.update({ where: { id: wf.id }, data: { activeVersionId: version.id } });
      activeVersionUpdated = true;
    }
    await syncSchedule(app, wf.id);
  }
  return { workflow, validation, activeVersionUpdated };
}

/** Next scheduled run times computed from the draft schedule node (for display). */
export function upcomingRuns(def: WorkflowDefinition, defaultTz: string, count = 3): string[] {
  const node = scheduleNodeOf(def.nodes);
  if (!node) return [];
  try {
    const spec = specForNode(node, defaultTz);
    return spec ? nextRunTimes(spec, new Date(), count).map((d) => d.toISOString()) : [];
  } catch {
    return [];
  }
}

const SECRET_CONFIG_KEYS = new Set(['token']);

/** Portable export: credential references and secret-like config values are removed. */
export function exportWorkflow(wf: Workflow): WorkflowExport {
  const def = definitionOfWorkflow(wf);
  return {
    format: 'ai-workflow-studio/workflow',
    version: 1,
    exportedAt: new Date().toISOString(),
    workflow: {
      name: wf.name,
      description: wf.description,
      definition: {
        ...def,
        nodes: def.nodes.map((n) => ({
          ...n,
          data: {
            ...n.data,
            credentialId: null,
            config: Object.fromEntries(Object.entries(n.data.config ?? {}).filter(([k]) => !SECRET_CONFIG_KEYS.has(k))),
          },
        })),
      },
    },
  };
}

/** Validate an imported definition: only registered node types are accepted. */
export function sanitizeImportedDefinition(def: unknown): WorkflowDefinition {
  const parsed = workflowDefinitionSchema.parse(def);
  const unknown = parsed.nodes.filter((n) => !getNodeDefinition(n.type)).map((n) => n.type);
  if (unknown.length) throw new StudioError('validation', `Unknown node types: ${[...new Set(unknown)].join(', ')}`);
  return {
    ...parsed,
    nodes: parsed.nodes.map((n) => ({ ...n, data: { ...n.data, credentialId: null } })),
  };
}
