import { createHash } from 'node:crypto';
import type { PrismaClient, Workflow, WorkflowVersion } from '@prisma/client';
import { workflowSettingsSchema } from '@studio/shared';
import { isUniqueViolation, json } from '../lib/prisma.js';

/** Stable JSON (sorted keys) so equal definitions hash identically. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function definitionHash(w: Pick<Workflow, 'nodes' | 'edges' | 'settings'>): string {
  const settings = workflowSettingsSchema.parse(w.settings ?? {});
  return createHash('sha256')
    .update(canonicalJson({ nodes: w.nodes, edges: w.edges, settings }))
    .digest('hex');
}

/**
 * Return an immutable snapshot of the workflow's current draft, creating a new
 * version only when the definition changed. Executions always reference a
 * version, so later edits never affect running executions.
 */
export async function ensureVersion(prisma: PrismaClient, workflow: Workflow): Promise<WorkflowVersion> {
  const hash = definitionHash(workflow);
  for (let i = 0; i < 3; i++) {
    const latest = await prisma.workflowVersion.findFirst({ where: { workflowId: workflow.id }, orderBy: { version: 'desc' } });
    if (latest?.hash === hash) return latest;
    try {
      return await prisma.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          version: (latest?.version ?? 0) + 1,
          hash,
          nodes: json(workflow.nodes),
          edges: json(workflow.edges),
          settings: json(workflowSettingsSchema.parse(workflow.settings ?? {})),
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err; // concurrent creator won; loop and re-read
    }
  }
  throw new Error('Could not create workflow version');
}
