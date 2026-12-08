import type { NodeStatus } from '@studio/shared';

export type EdgeState = 'idle' | 'active' | 'done' | 'failed' | 'skipped';

/** Colour/animation of a connection, derived from the run state of the nodes it joins. */
export function edgeState(source: NodeStatus | undefined, target: NodeStatus | undefined): EdgeState {
  if (target === 'RUNNING' && (source === 'SUCCESS' || source === undefined)) return 'active';
  if (source === 'SKIPPED' || (source === 'SUCCESS' && target === 'SKIPPED')) return 'skipped';
  if (source === 'SUCCESS' && target === 'FAILED') return 'failed';
  if (source === 'SUCCESS' && (target === 'SUCCESS' || target === 'WAITING')) return 'done';
  return 'idle';
}
