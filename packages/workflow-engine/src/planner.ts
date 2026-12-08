import type { NodeStatus, WorkflowDefinition } from '@studio/shared';
import { getNodeDefinition } from '@studio/node-registry';
import { buildGraph, reachableFrom, topologicalSort, type WorkflowGraph } from './graph.js';

/**
 * Execution planning is a pure function of the immutable workflow snapshot and
 * the persisted node states. Workers call `nextActions` after each node finishes
 * to decide what to enqueue next, which makes the engine restart-safe: the
 * plan can always be recomputed from the database.
 */

export interface NodeState {
  status: NodeStatus;
  output?: Record<string, unknown> | null;
}

export type NodeStates = Record<string, NodeState | undefined>;

export interface ExecutionPlan {
  graph: WorkflowGraph;
  triggerId: string;
  /** Nodes reachable from the trigger, in topological order. */
  order: string[];
  reachable: Set<string>;
}

export function createPlan(def: Pick<WorkflowDefinition, 'nodes' | 'edges'>, triggerId: string): ExecutionPlan {
  const graph = buildGraph(def);
  if (!graph.nodes.has(triggerId)) throw new Error(`Trigger node "${triggerId}" not found`);
  const { order } = topologicalSort(graph);
  if (!order) throw new Error('Workflow graph contains a cycle');
  const reachable = reachableFrom(graph, triggerId);
  return { graph, triggerId, order: order.filter((id) => reachable.has(id)), reachable };
}

const TERMINAL: ReadonlySet<NodeStatus> = new Set(['SUCCESS', 'SKIPPED', 'FAILED', 'CANCELLED']);
const DONE_OK: ReadonlySet<NodeStatus> = new Set(['SUCCESS', 'SKIPPED']);

export function isTerminal(status: NodeStatus | undefined): boolean {
  return status !== undefined && TERMINAL.has(status);
}

/** Whether an edge carries data, given the source state. Handles condition branches and disabled passthrough. */
function edgeIsActive(plan: ExecutionPlan, edge: { source: string; sourceHandle?: string | null }, states: NodeStates): boolean {
  const src = states[edge.source];
  if (!src) return false;
  if (src.status === 'SKIPPED') return src.output?.__passthrough === true;
  if (src.status !== 'SUCCESS') return false;
  const branch = src.output?.branch;
  if (typeof branch === 'string') {
    const srcNode = plan.graph.nodes.get(edge.source);
    const def = srcNode ? getNodeDefinition(srcNode.type) : undefined;
    const handle = edge.sourceHandle ?? def?.outputs[0]?.id ?? 'main';
    return handle === branch;
  }
  return true;
}

export interface NextActions {
  /** Nodes whose inputs are complete and that should run now. */
  run: string[];
  /** Nodes that will never run (inactive branch / no active input) and must be marked SKIPPED. */
  skip: string[];
  /** Disabled nodes to mark SKIPPED with passthrough. */
  passthrough: string[];
  /** All reachable nodes are terminal. */
  complete: boolean;
  /** Some node failed or was cancelled. */
  failed: boolean;
}

/**
 * Compute what should happen next. Idempotent: calling it twice with the same
 * states yields the same answer, so duplicate "advance" calls are harmless
 * (job ids are additionally de-duplicated by the queue).
 */
export function nextActions(plan: ExecutionPlan, states: NodeStates): NextActions {
  const run: string[] = [];
  const skip: string[] = [];
  const passthrough: string[] = [];
  let failed = false;
  // Work on a copy so decisions cascade within this call (skip propagates downstream).
  const s: NodeStates = { ...states };

  for (const id of plan.order) {
    const st = s[id]?.status;
    if (st === 'FAILED' || st === 'CANCELLED') failed = true;
    if (st && st !== 'PENDING' && st !== 'IDLE') continue;

    if (id === plan.triggerId) {
      run.push(id);
      continue;
    }
    const inEdges = (plan.graph.incoming.get(id) ?? []).filter((e) => plan.reachable.has(e.source));
    const allDone = inEdges.every((e) => DONE_OK.has(s[e.source]?.status as NodeStatus));
    if (!allDone) continue;
    const anyActive = inEdges.some((e) => edgeIsActive(plan, e, s));
    const node = plan.graph.nodes.get(id)!;
    if (!anyActive) {
      skip.push(id);
      s[id] = { status: 'SKIPPED', output: null };
    } else if (node.data.disabled) {
      passthrough.push(id);
      s[id] = { status: 'SKIPPED', output: { __passthrough: true } };
    } else {
      run.push(id);
    }
  }

  // Cascading skips may unlock more decisions; iterate until stable.
  if (skip.length || passthrough.length) {
    const more = nextActions(plan, s);
    for (const id of more.run) if (!run.includes(id)) run.push(id);
    for (const id of more.skip) if (!skip.includes(id)) skip.push(id);
    for (const id of more.passthrough) if (!passthrough.includes(id)) passthrough.push(id);
  }

  const complete = plan.order.every((id) => {
    if (run.includes(id)) return false;
    if (skip.includes(id) || passthrough.includes(id)) return true;
    return isTerminal(s[id]?.status);
  });
  return { run: failed ? [] : run, skip, passthrough, complete, failed };
}

/**
 * Build the data object a node receives: the merge of everything its active
 * upstream nodes produced, in topological order (later nodes win on key clashes).
 */
export function buildNodeInput(plan: ExecutionPlan, nodeId: string, states: NodeStates): Record<string, unknown> {
  const memo = new Map<string, Record<string, unknown>>();
  const accumulated = (id: string): Record<string, unknown> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const merged: Record<string, unknown> = {};
    const preds = (plan.graph.incoming.get(id) ?? [])
      .filter((e) => plan.reachable.has(e.source) && edgeIsActive(plan, e, states))
      .map((e) => e.source)
      .sort((a, b) => plan.order.indexOf(a) - plan.order.indexOf(b));
    for (const p of preds) Object.assign(merged, accumulated(p));
    const own = states[id]?.output;
    if (own && states[id]?.status === 'SUCCESS') {
      for (const [k, v] of Object.entries(own)) if (!k.startsWith('__') && k !== 'branch') merged[k] = v;
    }
    memo.set(id, merged);
    return merged;
  };
  const input: Record<string, unknown> = {};
  const preds = (plan.graph.incoming.get(nodeId) ?? [])
    .filter((e) => plan.reachable.has(e.source) && edgeIsActive(plan, e, states))
    .map((e) => e.source)
    .sort((a, b) => plan.order.indexOf(a) - plan.order.indexOf(b));
  for (const p of preds) Object.assign(input, accumulated(p));
  return input;
}
