import {
  type ValidationIssue,
  type ValidationResult,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
  workflowDefinitionSchema,
} from '@studio/shared';
import { credentialSpecFor, getNodeDefinition, parseNodeConfig } from '@studio/node-registry';

export interface WorkflowGraph {
  nodes: Map<string, WorkflowNode>;
  edges: WorkflowEdge[];
  incoming: Map<string, WorkflowEdge[]>;
  outgoing: Map<string, WorkflowEdge[]>;
}

export function buildGraph(def: Pick<WorkflowDefinition, 'nodes' | 'edges'>): WorkflowGraph {
  const nodes = new Map<string, WorkflowNode>();
  for (const n of def.nodes) nodes.set(n.id, n);
  const incoming = new Map<string, WorkflowEdge[]>();
  const outgoing = new Map<string, WorkflowEdge[]>();
  for (const id of nodes.keys()) {
    incoming.set(id, []);
    outgoing.set(id, []);
  }
  const edges: WorkflowEdge[] = [];
  for (const e of def.edges) {
    if (!nodes.has(e.source) || !nodes.has(e.target)) continue;
    edges.push(e);
    outgoing.get(e.source)!.push(e);
    incoming.get(e.target)!.push(e);
  }
  return { nodes, edges, incoming, outgoing };
}

/** Kahn's algorithm. Returns null order + the nodes on cycles when the graph is not a DAG. */
export function topologicalSort(graph: WorkflowGraph): { order: string[] | null; cyclic: string[] } {
  const indeg = new Map<string, number>();
  for (const id of graph.nodes.keys()) indeg.set(id, graph.incoming.get(id)!.length);
  // Stable ordering: process nodes in definition order.
  const queue = [...graph.nodes.keys()].filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const e of graph.outgoing.get(id)!) {
      const d = indeg.get(e.target)! - 1;
      indeg.set(e.target, d);
      if (d === 0) queue.push(e.target);
    }
  }
  if (order.length !== graph.nodes.size) {
    return { order: null, cyclic: [...graph.nodes.keys()].filter((id) => !order.includes(id)) };
  }
  return { order, cyclic: [] };
}

export function reachableFrom(graph: WorkflowGraph, startId: string): Set<string> {
  const seen = new Set<string>([startId]);
  const stack = [startId];
  while (stack.length) {
    const id = stack.pop()!;
    for (const e of graph.outgoing.get(id) ?? []) {
      if (!seen.has(e.target)) {
        seen.add(e.target);
        stack.push(e.target);
      }
    }
  }
  return seen;
}

export function ancestorsOf(graph: WorkflowGraph, nodeId: string): Set<string> {
  const seen = new Set<string>();
  const stack = [nodeId];
  while (stack.length) {
    const id = stack.pop()!;
    for (const e of graph.incoming.get(id) ?? []) {
      if (!seen.has(e.source)) {
        seen.add(e.source);
        stack.push(e.source);
      }
    }
  }
  return seen;
}

export function findTriggerNodes(graph: WorkflowGraph): WorkflowNode[] {
  return [...graph.nodes.values()].filter((n) => getNodeDefinition(n.type)?.isTrigger);
}

/** Choose the trigger an execution starts from. */
export function selectTrigger(
  graph: WorkflowGraph,
  triggerType: 'MANUAL' | 'SCHEDULE' | 'WEBHOOK' | 'RETRY',
  preferredNodeId?: string,
): WorkflowNode | undefined {
  const triggers = findTriggerNodes(graph).filter((t) => !t.data.disabled);
  if (preferredNodeId) {
    const t = triggers.find((n) => n.id === preferredNodeId);
    if (t) return t;
  }
  const wanted = triggerType === 'SCHEDULE' ? 'trigger.schedule' : triggerType === 'WEBHOOK' ? 'trigger.webhook' : 'trigger.manual';
  return triggers.find((t) => t.type === wanted) ?? (triggerType === 'MANUAL' ? triggers[0] : undefined);
}

export interface ValidateOptions {
  /** In demo mode credentials are not required. */
  demoMode: boolean;
  /** Ids of credentials owned by the user, with their provider, for reference checks. */
  credentials?: Map<string, string>;
  /** Contents of the owner's Local Stock Media Library (checked when a node uses it). */
  mediaLibrary?: MediaLibrarySummary;
  /** Whether the server has the contact details Wikimedia requires in the User-Agent (WIKIMEDIA_CONTACT). */
  wikimediaContactConfigured?: boolean;
}

/** Counts of usable items in a Local Stock Media Library, overall and per (lower-case) category. */
export interface MediaLibrarySummary {
  videos: number;
  images: number;
  landscape: number;
  portrait: number;
  square: number;
  categories: Record<string, { videos: number; images: number }>;
}

/** Fewer items than this and consecutive scenes visibly repeat the same footage. */
export const MEDIA_LIBRARY_LOW_WATERMARK = 3;

function checkMediaLibrary(
  node: { id: string },
  displayName: string,
  config: Record<string, unknown>,
  lib: MediaLibrarySummary,
  issues: ValidationIssue[],
): void {
  const allowImages = config.libraryAllowImages !== false;
  const category = typeof config.libraryCategory === 'string' ? config.libraryCategory.trim().toLowerCase() : '';
  const counts = category ? (lib.categories[category] ?? { videos: 0, images: 0 }) : { videos: lib.videos, images: lib.images };
  const usable = counts.videos + (allowImages ? counts.images : 0);
  const where = category ? ` in category "${category}"` : '';
  if (usable === 0) {
    const hint =
      !allowImages && counts.images > 0
        ? ` It has ${counts.images} photo(s), but "Also use photos" is off.`
        : category && lib.videos + lib.images > 0
          ? ` Other categories: ${Object.keys(lib.categories).join(', ') || '(none set)'}.`
          : '';
    issues.push({
      severity: 'error',
      code: 'MEDIA_LIBRARY_EMPTY',
      message: `${displayName}: the Local Stock Media Library has no usable ${allowImages ? 'videos or photos' : 'videos'}${where}.${hint} Upload licensed media under Settings → Media library.`,
      nodeId: node.id,
    });
    return;
  }
  if (usable < MEDIA_LIBRARY_LOW_WATERMARK) {
    issues.push({
      severity: 'warning',
      code: 'MEDIA_LIBRARY_SMALL',
      message: `${displayName}: only ${usable} usable item(s)${where} in the Local Stock Media Library; scenes will reuse the same footage. Add more media for variety.`,
      nodeId: node.id,
    });
  }
}

/**
 * Full static validation: schema, registered types, node configs, edges/handles,
 * cycles, trigger presence, reachability, data dependencies and credentials.
 */
export function validateWorkflow(input: unknown, opts: ValidateOptions): ValidationResult {
  const issues: ValidationIssue[] = [];
  const parsed = workflowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 20)) {
      issues.push({ severity: 'error', code: 'SCHEMA', message: `${i.path.join('.')}: ${i.message}` });
    }
    return { valid: false, issues };
  }
  const def = parsed.data;

  // Node level checks
  const ids = new Set<string>();
  const singletonCount = new Map<string, number>();
  for (const node of def.nodes) {
    if (ids.has(node.id)) {
      issues.push({ severity: 'error', code: 'DUPLICATE_NODE_ID', message: `Duplicate node id "${node.id}"`, nodeId: node.id });
    }
    ids.add(node.id);
    const nd = getNodeDefinition(node.type);
    if (!nd) {
      issues.push({ severity: 'error', code: 'UNKNOWN_NODE_TYPE', message: `Unknown node type "${node.type}"`, nodeId: node.id });
      continue;
    }
    if (nd.singleton) singletonCount.set(nd.type, (singletonCount.get(nd.type) ?? 0) + 1);
    const cfg = parseNodeConfig(node.type, node.data.config);
    if (!cfg.success) {
      for (const i of cfg.issues.slice(0, 5)) {
        issues.push({
          severity: 'error',
          code: 'INVALID_CONFIG',
          message: `${nd.displayName}: ${i.path.join('.') || 'config'} — ${i.message}`,
          nodeId: node.id,
        });
      }
    }
    if (node.data.disabled) continue;
    if (nd.credential) {
      const config = cfg.success ? cfg.data : {};
      const usesDemoProvider = config.provider === 'demo';
      const credId = node.data.credentialId;
      // The accepted credential can depend on the configuration (e.g. Video Generation provider).
      const spec = credentialSpecFor(nd, config);
      if (credId && opts.credentials) {
        const provider = opts.credentials.get(credId);
        const accepted = spec?.providers ?? nd.credential.providers;
        if (!provider) {
          issues.push({
            severity: 'error',
            code: 'CREDENTIAL_NOT_FOUND',
            message: `${nd.displayName}: selected credential no longer exists`,
            nodeId: node.id,
          });
        } else if (!accepted.includes(provider as never)) {
          issues.push({
            severity: 'error',
            code: 'CREDENTIAL_TYPE',
            message: `${nd.displayName}: credential type "${provider}" is not accepted${spec ? ` (select a ${spec.label})` : ''}`,
            nodeId: node.id,
          });
        }
      }
      if (!opts.demoMode && spec?.requiredInRealMode && !usesDemoProvider && !credId) {
        issues.push({
          severity: 'error',
          code: 'CREDENTIAL_REQUIRED',
          message: `${nd.displayName}: select a ${spec.label} (required outside demo mode)`,
          nodeId: node.id,
        });
      }
      if (!opts.demoMode && usesDemoProvider) {
        issues.push({
          severity: 'warning',
          code: 'DEMO_PROVIDER_IN_REAL_MODE',
          message: `${nd.displayName}: uses the demo provider; output will be clearly labelled as demo media`,
          nodeId: node.id,
        });
      }
    }
    if (node.type === 'video.generate' && cfg.success && cfg.data.provider === 'local_library' && opts.mediaLibrary) {
      checkMediaLibrary(node, nd.displayName, cfg.data, opts.mediaLibrary, issues);
    }
    if (
      node.type === 'video.generate' &&
      cfg.success &&
      cfg.data.provider === 'wikimedia' &&
      !opts.demoMode &&
      opts.wikimediaContactConfigured === false
    ) {
      issues.push({
        severity: 'error',
        code: 'WIKIMEDIA_CONTACT_MISSING',
        message: `${nd.displayName}: Wikimedia Commons needs contact details. Set WIKIMEDIA_CONTACT in .env to your email address or website and restart the server (Wikimedia's User-Agent policy blocks anonymous clients).`,
        nodeId: node.id,
      });
    }
    if (node.type === 'ai.gemini' && cfg.success && typeof cfg.data.maxWaitMinutes === 'number') {
      const limit = def.settings.executionTimeoutMinutes;
      if (cfg.data.maxWaitMinutes >= limit) {
        issues.push({
          severity: 'warning',
          code: 'GEMINI_WAIT_EXCEEDS_LIMIT',
          message: `${nd.displayName}: maximum waiting time (${cfg.data.maxWaitMinutes} min) is not shorter than the workflow's execution time limit (${limit} min); the run would hit the limit before Gemini's last retry`,
          nodeId: node.id,
        });
      }
    }
  }
  for (const [type, count] of singletonCount) {
    if (count > 1) {
      issues.push({ severity: 'error', code: 'SINGLETON', message: `Only one "${getNodeDefinition(type)?.displayName}" node is allowed` });
    }
  }

  // Edge level checks
  const edgeKeys = new Set<string>();
  for (const e of def.edges) {
    const src = def.nodes.find((n) => n.id === e.source);
    const dst = def.nodes.find((n) => n.id === e.target);
    if (!src || !dst) {
      issues.push({ severity: 'error', code: 'DANGLING_EDGE', message: 'Connection references a missing node', edgeId: e.id });
      continue;
    }
    if (e.source === e.target) {
      issues.push({ severity: 'error', code: 'SELF_LOOP', message: 'A node cannot connect to itself', edgeId: e.id, nodeId: e.source });
    }
    const key = `${e.source}|${e.sourceHandle ?? 'main'}|${e.target}`;
    if (edgeKeys.has(key)) {
      issues.push({ severity: 'warning', code: 'DUPLICATE_EDGE', message: 'Duplicate connection', edgeId: e.id });
    }
    edgeKeys.add(key);
    const srcDef = getNodeDefinition(src.type);
    const dstDef = getNodeDefinition(dst.type);
    if (dstDef && !dstDef.hasInput) {
      issues.push({
        severity: 'error',
        code: 'TRIGGER_INPUT',
        message: `${dstDef.displayName} cannot have incoming connections`,
        edgeId: e.id,
        nodeId: dst.id,
      });
    }
    if (srcDef) {
      if (srcDef.outputs.length === 0) {
        issues.push({
          severity: 'error',
          code: 'NO_OUTPUT',
          message: `${srcDef.displayName} has no outputs`,
          edgeId: e.id,
          nodeId: src.id,
        });
      } else {
        const handle = e.sourceHandle ?? srcDef.outputs[0]!.id;
        if (!srcDef.outputs.some((o) => o.id === handle)) {
          issues.push({
            severity: 'error',
            code: 'INVALID_HANDLE',
            message: `${srcDef.displayName} has no output "${handle}"`,
            edgeId: e.id,
            nodeId: src.id,
          });
        }
      }
    }
  }

  const graph = buildGraph(def);
  const { order, cyclic } = topologicalSort(graph);
  if (!order) {
    for (const id of cyclic) {
      issues.push({ severity: 'error', code: 'CYCLE', message: 'Node is part of a cycle — workflows must be acyclic', nodeId: id });
    }
  }

  const triggers = findTriggerNodes(graph).filter((t) => !t.data.disabled);
  if (triggers.length === 0) {
    issues.push({ severity: 'error', code: 'NO_TRIGGER', message: 'Add a trigger node (Schedule, Manual or Webhook)' });
  }

  const reachable = new Set<string>();
  for (const t of triggers) for (const id of reachableFrom(graph, t.id)) reachable.add(id);
  for (const node of def.nodes) {
    const nd = getNodeDefinition(node.type);
    if (!nd || nd.isTrigger) continue;
    if (!reachable.has(node.id)) {
      issues.push({
        severity: 'warning',
        code: 'UNREACHABLE',
        message: `${node.data.label ?? nd.displayName} is not connected to a trigger and will not run`,
        nodeId: node.id,
      });
    }
  }

  // Data dependency checks: every required key must be provided by some ancestor.
  if (order) {
    for (const node of def.nodes) {
      const nd = getNodeDefinition(node.type);
      if (!nd || !reachable.has(node.id) || nd.requires.length === 0) continue;
      const provided = new Set<string>();
      for (const a of ancestorsOf(graph, node.id)) {
        const an = graph.nodes.get(a)!;
        const ad = getNodeDefinition(an.type);
        if (ad && !an.data.disabled) for (const p of ad.provides) provided.add(p);
      }
      const missing = nd.requires.filter((r) => !provided.has(r));
      if (missing.length) {
        issues.push({
          severity: 'error',
          code: 'MISSING_INPUT',
          message: `${node.data.label ?? nd.displayName} needs upstream data: ${missing.join(', ')} (${describeProviders(missing)})`,
          nodeId: node.id,
        });
      }
    }
  }

  const errors = issues.filter((i) => i.severity === 'error');
  return {
    valid: errors.length === 0,
    issues,
    ...(order && errors.length === 0 ? { order } : {}),
    ...(triggers[0] ? { triggerNodeId: triggers[0].id } : {}),
  };
}

const PROVIDER_HINT: Record<string, string> = {
  prompt: 'Prompt Input',
  content: 'Google Gemini',
  clips: 'Video Generation',
  voiceover: 'Voiceover',
  video: 'Video Rendering',
};

function describeProviders(keys: string[]): string {
  return keys.map((k) => `add ${PROVIDER_HINT[k] ?? k}`).join(', ');
}
