import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
} from '@xyflow/react';
import { defaultNodeConfig, getNodeDefinition } from '@studio/node-registry';
import type { NodeStatus, NodeStatusDetail, ValidationIssue, WorkflowDefinition, WorkflowSettings } from '@studio/shared';
import { create } from 'zustand';
import { layoutGraph } from './layout';

/** Edge renderer registered in the builder (orthogonal path, run-state colours). */
export const EDGE_TYPE = 'studio';

export interface StudioNodeData extends Record<string, unknown> {
  label?: string;
  config: Record<string, unknown>;
  credentialId?: string | null;
  disabled?: boolean;
  notes?: string;
}

export type StudioNode = Node<StudioNodeData>;

export interface RunState {
  status: NodeStatus;
  progress?: number | null;
  message?: string | null;
  error?: string | null;
  durationMs?: number | null;
  /** Finer status: "retrying", "waiting_for_provider" or "using_fallback". */
  detail?: NodeStatusDetail | null;
  /** ISO time of the next attempt of a delayed retry. */
  retryAt?: string | null;
}

interface Snapshot {
  nodes: StudioNode[];
  edges: Edge[];
}

interface EditorState {
  workflowId: string | null;
  nodes: StudioNode[];
  edges: Edge[];
  settings: WorkflowSettings;
  past: Snapshot[];
  future: Snapshot[];
  dirty: boolean;
  clipboard: Snapshot | null;
  runStates: Record<string, RunState>;
  activeExecutionId: string | null;
  lastCommitKey: string | null;
  lastCommitAt: number;
  issues: ValidationIssue[];
  issuesByNode: Record<string, 'error' | 'warning'>;
  /** View state (not part of undo history). */
  executionActive: boolean;
  editable: boolean;
  setIssues: (issues: ValidationIssue[]) => void;

  load: (workflowId: string, def: WorkflowDefinition) => void;
  markSaved: () => void;
  onNodesChange: (changes: NodeChange<StudioNode>[]) => void;
  onEdgesChange: (changes: EdgeChange[]) => void;
  onConnect: (c: Connection) => void;
  commit: (coalesceKey?: string) => void;
  addNode: (type: string, position: { x: number; y: number }) => string | null;
  updateNodeData: (id: string, patch: Partial<StudioNodeData>, coalesceKey?: string) => void;
  renameNodeId: (oldId: string, newId: string) => string | null;
  deleteSelected: () => void;
  removeEdge: (id: string) => void;
  duplicateSelected: () => void;
  copySelected: () => void;
  paste: () => void;
  undo: () => void;
  redo: () => void;
  /** Tidy the graph. `silent` applies the layout without an undo step or marking the draft dirty. */
  autoLayout: (opts?: { viewport?: { width: number; height: number }; silent?: boolean }) => void;
  setSettings: (s: WorkflowSettings) => void;
  replaceDefinition: (def: WorkflowDefinition) => void;
  setRunStates: (s: Record<string, RunState>, executionId: string | null) => void;
  patchRunState: (nodeId: string, s: Partial<RunState>) => void;
  toDefinition: () => WorkflowDefinition;
}

const HISTORY_LIMIT = 100;

const DEFAULT_SETTINGS: WorkflowSettings = {
  overlapPolicy: 'skip',
  timezone: 'UTC',
  maxCostPerExecution: null,
  executionTimeoutMinutes: 120,
};

export function toFlow(def: WorkflowDefinition): Snapshot {
  return {
    nodes: def.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      position: n.position,
      data: {
        config: n.data.config ?? {},
        credentialId: n.data.credentialId ?? null,
        ...(n.data.label ? { label: n.data.label } : {}),
        ...(n.data.disabled ? { disabled: true } : {}),
        ...(n.data.notes ? { notes: n.data.notes } : {}),
      },
    })),
    edges: def.edges.map((e) => ({
      id: e.id,
      type: EDGE_TYPE,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
      ...(e.sourceHandle && e.sourceHandle !== 'main' ? { label: e.sourceHandle } : {}),
    })),
  };
}

function fromFlow(nodes: StudioNode[], edges: Edge[], settings: WorkflowSettings): WorkflowDefinition {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.type ?? '',
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
      data: {
        config: n.data.config,
        credentialId: n.data.credentialId ?? null,
        ...(n.data.label ? { label: n.data.label } : {}),
        ...(n.data.disabled ? { disabled: true } : {}),
        ...(n.data.notes ? { notes: n.data.notes } : {}),
      },
    })),
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
    })),
    settings,
  };
}

function uniqueId(base: string, taken: Set<string>): string {
  const clean = base.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 50) || 'node';
  if (!taken.has(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.has(`${clean}_${i}`)) return `${clean}_${i}`;
}

function baseIdFor(type: string): string {
  return type.split('.').pop() ?? 'node';
}

function freshConfig(type: string): Record<string, unknown> {
  const config = defaultNodeConfig(type);
  if (type === 'trigger.webhook') {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    config.token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return config;
}

const snapshot = (s: { nodes: StudioNode[]; edges: Edge[] }): Snapshot => ({
  nodes: s.nodes.map((n) => ({ ...n, selected: false, data: structuredClone(n.data) })),
  edges: s.edges.map((e) => ({ ...e, selected: false })),
});

export const useEditor = create<EditorState>((set, get) => ({
  workflowId: null,
  nodes: [],
  edges: [],
  settings: DEFAULT_SETTINGS,
  past: [],
  future: [],
  dirty: false,
  clipboard: null,
  runStates: {},
  activeExecutionId: null,
  lastCommitKey: null,
  lastCommitAt: 0,
  issues: [],
  issuesByNode: {},
  executionActive: false,
  editable: false,
  setIssues: (issues) => {
    const byNode: Record<string, 'error' | 'warning'> = {};
    for (const i of issues) if (i.nodeId && byNode[i.nodeId] !== 'error') byNode[i.nodeId] = i.severity;
    set({ issues, issuesByNode: byNode });
  },

  load: (workflowId, def) => {
    const flow = toFlow(def);
    set({
      workflowId,
      ...flow,
      settings: { ...DEFAULT_SETTINGS, ...def.settings },
      past: [],
      future: [],
      dirty: false,
      runStates: {},
      activeExecutionId: null,
      lastCommitKey: null,
      issues: [],
      issuesByNode: {},
      executionActive: false,
    });
  },
  markSaved: () => set({ dirty: false }),

  /** Push the current graph onto the undo stack. Rapid edits with the same key are coalesced. */
  commit: (coalesceKey) => {
    const s = get();
    const now = Date.now();
    if (coalesceKey && s.lastCommitKey === coalesceKey && now - s.lastCommitAt < 1200) {
      set({ lastCommitAt: now });
      return;
    }
    set({ past: [...s.past.slice(-HISTORY_LIMIT + 1), snapshot(s)], future: [], lastCommitKey: coalesceKey ?? null, lastCommitAt: now });
  },

  onNodesChange: (changes) => {
    const structural = changes.some((c) => c.type === 'remove' || c.type === 'add');
    const dragEnd = changes.some((c) => c.type === 'position' && c.dragging === false);
    const dragStart = changes.some((c) => c.type === 'position' && c.dragging === true) && get().lastCommitKey !== 'drag';
    if (structural || dragStart) get().commit(dragStart ? 'drag' : undefined);
    const moved = changes.some((c) => c.type === 'position' || structural);
    set((s) => ({ nodes: applyNodeChanges(changes, s.nodes), dirty: s.dirty || moved }));
    if (dragEnd) set({ lastCommitKey: null });
  },
  onEdgesChange: (changes) => {
    const structural = changes.some((c) => c.type === 'remove');
    if (structural) get().commit();
    set((s) => ({ edges: applyEdgeChanges(changes, s.edges), dirty: s.dirty || structural }));
  },
  onConnect: (c) => {
    if (!c.source || !c.target || c.source === c.target) return;
    const s = get();
    // One edge per source handle → target pair.
    if (s.edges.some((e) => e.source === c.source && e.target === c.target && (e.sourceHandle ?? null) === (c.sourceHandle ?? null)))
      return;
    s.commit();
    const id = `e-${c.source}-${c.sourceHandle && c.sourceHandle !== 'main' ? `${c.sourceHandle}-` : ''}${c.target}`;
    set({
      edges: addEdge(
        { ...c, id, type: EDGE_TYPE, ...(c.sourceHandle && c.sourceHandle !== 'main' ? { label: c.sourceHandle } : {}) },
        s.edges,
      ),
      dirty: true,
    });
  },

  addNode: (type, position) => {
    const def = getNodeDefinition(type);
    if (!def) return null;
    const s = get();
    if (def.singleton && s.nodes.some((n) => n.type === type)) return null;
    s.commit();
    const id = uniqueId(baseIdFor(type), new Set(s.nodes.map((n) => n.id)));
    const node: StudioNode = { id, type, position, data: { config: freshConfig(type), credentialId: null }, selected: true };
    set({ nodes: [...s.nodes.map((n) => ({ ...n, selected: false })), node], dirty: true });
    return id;
  },

  updateNodeData: (id, patch, coalesceKey) => {
    get().commit(coalesceKey ? `${id}:${coalesceKey}` : undefined);
    set((s) => ({ nodes: s.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)), dirty: true }));
  },

  renameNodeId: (oldId, newId) => {
    const s = get();
    const clean = newId.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(clean) || clean === oldId) return null;
    if (s.nodes.some((n) => n.id === clean)) return null;
    s.commit();
    set({
      nodes: s.nodes.map((n) => (n.id === oldId ? { ...n, id: clean } : n)),
      edges: s.edges.map((e) => {
        const source = e.source === oldId ? clean : e.source;
        const target = e.target === oldId ? clean : e.target;
        return {
          ...e,
          source,
          target,
          id:
            e.source === oldId || e.target === oldId
              ? `e-${source}-${e.sourceHandle && e.sourceHandle !== 'main' ? `${e.sourceHandle}-` : ''}${target}`
              : e.id,
        };
      }),
      dirty: true,
    });
    return clean;
  },

  deleteSelected: () => {
    const s = get();
    const ids = new Set(s.nodes.filter((n) => n.selected).map((n) => n.id));
    const edgeSel = s.edges.filter((e) => e.selected);
    if (!ids.size && !edgeSel.length) return;
    s.commit();
    set({
      nodes: s.nodes.filter((n) => !ids.has(n.id)),
      edges: s.edges.filter((e) => !e.selected && !ids.has(e.source) && !ids.has(e.target)),
      dirty: true,
    });
  },

  removeEdge: (id) => {
    const s = get();
    if (!s.edges.some((e) => e.id === id)) return;
    s.commit();
    set({ edges: s.edges.filter((e) => e.id !== id), dirty: true });
  },

  copySelected: () => {
    const s = get();
    const nodes = s.nodes.filter((n) => n.selected);
    if (!nodes.length) return;
    const ids = new Set(nodes.map((n) => n.id));
    set({ clipboard: snapshot({ nodes, edges: s.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) }) });
  },

  paste: () => {
    const s = get();
    if (!s.clipboard?.nodes.length) return;
    s.commit();
    const taken = new Set(s.nodes.map((n) => n.id));
    const map = new Map<string, string>();
    const pasted: StudioNode[] = [];
    for (const n of s.clipboard.nodes) {
      const def = getNodeDefinition(n.type ?? '');
      if (def?.singleton && s.nodes.some((x) => x.type === n.type)) continue;
      const id = uniqueId(n.id, taken);
      taken.add(id);
      map.set(n.id, id);
      const data = structuredClone(n.data);
      if (n.type === 'trigger.webhook') data.config = { ...data.config, token: freshConfig('trigger.webhook').token as string };
      pasted.push({ ...n, id, position: { x: n.position.x + 40, y: n.position.y + 40 }, data, selected: true });
    }
    const edges = s.clipboard.edges
      .filter((e) => map.has(e.source) && map.has(e.target))
      .map((e) => ({
        ...e,
        id: `e-${map.get(e.source)}-${e.sourceHandle && e.sourceHandle !== 'main' ? `${e.sourceHandle}-` : ''}${map.get(e.target)}`,
        source: map.get(e.source)!,
        target: map.get(e.target)!,
      }));
    set({ nodes: [...s.nodes.map((n) => ({ ...n, selected: false })), ...pasted], edges: [...s.edges, ...edges], dirty: true });
  },

  duplicateSelected: () => {
    get().copySelected();
    get().paste();
  },

  undo: () => {
    const s = get();
    const prev = s.past[s.past.length - 1];
    if (!prev) return;
    set({
      past: s.past.slice(0, -1),
      future: [snapshot(s), ...s.future],
      nodes: prev.nodes,
      edges: prev.edges,
      dirty: true,
      lastCommitKey: null,
    });
  },
  redo: () => {
    const s = get();
    const next = s.future[0];
    if (!next) return;
    set({
      future: s.future.slice(1),
      past: [...s.past, snapshot(s)],
      nodes: next.nodes,
      edges: next.edges,
      dirty: true,
      lastCommitKey: null,
    });
  },

  autoLayout: (opts = {}) => {
    const s = get();
    if (!s.nodes.length) return;
    if (!opts.silent) s.commit();
    const positions = layoutGraph(
      s.nodes.map((n) => ({ id: n.id, width: n.measured?.width, height: n.measured?.height })),
      s.edges,
      opts.viewport ? { viewport: opts.viewport } : {},
    );
    set({
      nodes: s.nodes.map((n) => (positions[n.id] ? { ...n, position: positions[n.id]! } : n)),
      ...(opts.silent ? {} : { dirty: true }),
    });
  },

  setSettings: (settings) => set({ settings, dirty: true }),

  replaceDefinition: (def) => {
    get().commit();
    const flow = toFlow(def);
    set({ ...flow, settings: { ...DEFAULT_SETTINGS, ...def.settings }, dirty: true });
  },

  setRunStates: (runStates, executionId) => set({ runStates, activeExecutionId: executionId }),
  patchRunState: (nodeId, patch) =>
    set((s) => ({ runStates: { ...s.runStates, [nodeId]: { ...(s.runStates[nodeId] ?? { status: 'PENDING' }), ...patch } } })),

  toDefinition: () => {
    const s = get();
    return fromFlow(s.nodes, s.edges, s.settings);
  },
}));
