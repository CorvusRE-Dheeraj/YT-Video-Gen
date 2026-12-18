import { STUDIO_STAGES } from '@studio/node-registry';
import type { ExecutionDetail, NodeExecution } from '../../lib/types';

export type StageStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'retrying'
  | 'waiting'
  | 'fallback'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'approval';

export interface StageView {
  id: string;
  label: string;
  status: StageStatus;
  attempts: number;
  durationMs: number | null;
  startedAt: string | null;
  retryAt: string | null;
  error: string | null;
}

type Rows = Pick<NodeExecution, 'status' | 'statusDetail'>[];

/**
 * Combine the node executions of one stage into a single display status. Node rows are created only
 * when the engine reaches a node, so "no rows" means "not reached yet" (or never, once the run ended).
 * `inWorkflow` is false when the stage's nodes are absent from, or disabled in, the run's snapshot.
 */
export function stageStatus(nodes: Rows, executionStatus: string, inWorkflow = true): StageStatus {
  if (!inWorkflow) return 'skipped';
  if (!nodes.length) return executionStatus === 'CANCELLED' ? 'cancelled' : 'pending';
  const has = (s: string) => nodes.some((n) => n.status === s);
  if (has('FAILED')) return 'failed';
  if (nodes.some((n) => n.statusDetail === 'waiting_for_provider' && n.status === 'PENDING')) return 'waiting';
  if (nodes.some((n) => n.statusDetail === 'retrying' && n.status === 'PENDING')) return 'retrying';
  if (has('WAITING')) return 'approval';
  if (has('RUNNING')) return nodes.some((n) => n.statusDetail === 'using_fallback') ? 'fallback' : 'running';
  if (has('CANCELLED')) return 'cancelled';
  if (nodes.every((n) => n.status === 'SKIPPED')) return 'skipped';
  if (nodes.every((n) => n.status === 'SUCCESS' || n.status === 'SKIPPED'))
    return nodes.some((n) => n.statusDetail === 'using_fallback') ? 'fallback' : 'completed';
  if (executionStatus === 'CANCELLED') return 'cancelled';
  return 'pending';
}

/** The 11 production stages of an execution, from its persisted node states. */
export function buildStages(
  detail: Pick<ExecutionDetail, 'nodes' | 'status'> & { workflowVersion?: Pick<ExecutionDetail['workflowVersion'], 'nodes'> },
): StageView[] {
  const snapshot = detail.workflowVersion?.nodes;
  return STUDIO_STAGES.map((stage) => {
    const types = stage.types as readonly string[];
    const nodes = detail.nodes.filter((n) => types.includes(n.nodeType));
    const inWorkflow = snapshot ? snapshot.some((n) => types.includes(n.type) && !n.data.disabled) : nodes.length > 0;
    const started = nodes.map((n) => n.startedAt).filter((s): s is string => !!s);
    return {
      id: stage.id,
      label: stage.label,
      status: stageStatus(nodes, detail.status, inWorkflow),
      attempts: Math.max(0, ...nodes.map((n) => n.attempt)),
      durationMs: nodes.some((n) => n.durationMs != null) ? nodes.reduce((a, n) => a + (n.durationMs ?? 0), 0) : null,
      startedAt: started.sort()[0] ?? null,
      retryAt: nodes.find((n) => n.retryAt)?.retryAt ?? null,
      error: nodes.find((n) => n.errorMessage)?.errorMessage ?? null,
    };
  });
}
