import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background,
  BackgroundVariant,
  ConnectionLineType,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type EdgeTypes,
  type NodeTypes,
} from '@xyflow/react';
import { NODE_DEFINITIONS, getNodeDefinition, type NodeCategory } from '@studio/node-registry';
import {
  TERMINAL_EXECUTION_STATUSES,
  workflowExportSchema,
  type ExecutionEvent,
  type ValidationIssue,
  type ValidationResult,
} from '@studio/shared';
import {
  Ban,
  CheckCircle2,
  ChevronLeft,
  Download,
  Hand,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Redo2,
  Save,
  Settings2,
  Square,
  Undo2,
  Upload,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { CATEGORY_COLORS } from '../components/node-icon';
import { ConfirmDialog, Dialog } from '../components/ui/dialog';
import { Badge, Button, ErrorBlock, Field, Input, Kbd, LoadingBlock, Select, Switch, Tooltip } from '../components/ui/primitives';
import { CanvasControls, FIT_OPTIONS } from '../editor/CanvasControls';
import { ConfigPanel } from '../editor/ConfigPanel';
import { ExecutionPanel } from '../editor/ExecutionPanel';
import { findFreePosition, hasOverlaps, NODE_HEIGHT, NODE_WIDTH } from '../editor/layout';
import { DRAG_MIME, NodePalette } from '../editor/NodePalette';
import { ResizeHandle } from '../editor/ResizeHandle';
import { EDGE_TYPE, useEditor, type RunState } from '../editor/store';
import { StudioEdge } from '../editor/StudioEdge';
import { nodeDisplayStatus, STATUS_META, StudioNodeView } from '../editor/StudioNodeView';
import { useCan } from '../hooks/auth';
import { useSettings } from '../hooks/queries';
import { useEventStream } from '../hooks/sse';
import { ApiError, api, errorMessage } from '../lib/api';
import { cn, formatDuration, relativeTime } from '../lib/format';
import type { ExecutionDetail, ExecutionLog, SaveWorkflowResponse, WorkflowDetail } from '../lib/types';
import { usePageTitle } from '../stores/header';
import { useUi } from '../stores/ui';
import { downloadJson } from './Workflows';

const nodeTypes: NodeTypes = Object.fromEntries(NODE_DEFINITIONS.map((d) => [d.type, StudioNodeView]));
const edgeTypes: EdgeTypes = { [EDGE_TYPE]: StudioEdge };
const DEFAULT_EDGE_OPTIONS = { type: EDGE_TYPE } as const;
const CONNECTION_LINE_STYLE = { strokeWidth: 2.5, stroke: 'var(--accent)' } as const;
const MINIMAP_KEY = 'studio-builder-minimap';

function readMinimapPref(): boolean {
  try {
    return localStorage.getItem(MINIMAP_KEY) !== 'hidden';
  } catch {
    return true;
  }
}

/** Overall run status, centred above the canvas. */
function RunStatusPill({ exec, total }: { exec: ExecutionDetail; total: number }) {
  const runStates = useEditor((s) => s.runStates);
  const finished = Object.values(runStates).filter((r) => ['SUCCESS', 'SKIPPED', 'FAILED', 'CANCELLED'].includes(r.status)).length;
  const s = exec.status;
  const tone =
    s === 'SUCCESS'
      ? 'text-success border-success/30'
      : s === 'FAILED'
        ? 'text-danger border-danger/30'
        : s === 'WAITING_FOR_APPROVAL'
          ? 'text-warning border-warning/40'
          : s === 'CANCELLED' || s === 'SKIPPED'
            ? 'text-muted border-line'
            : 'text-info border-info/30';
  const Icon =
    s === 'SUCCESS'
      ? CheckCircle2
      : s === 'FAILED'
        ? XCircle
        : s === 'WAITING_FOR_APPROVAL'
          ? Hand
          : s === 'CANCELLED' || s === 'SKIPPED'
            ? Ban
            : Loader2;
  const text =
    s === 'SUCCESS'
      ? `Succeeded${exec.duration !== null ? ` in ${formatDuration(exec.duration)}` : ''}`
      : s === 'FAILED'
        ? `Failed${exec.failedNodeId ? ` at ${exec.failedNodeId}` : ''}`
        : s === 'WAITING_FOR_APPROVAL'
          ? 'Waiting for your approval'
          : s === 'CANCELLED'
            ? 'Cancelled'
            : s === 'SKIPPED'
              ? 'Skipped'
              : s === 'QUEUED'
                ? 'Queued'
                : `Running · ${Math.min(finished, total)} of ${total} nodes done`;
  return (
    <Panel position="top-center" className="!mt-3">
      <div
        className={cn(
          'flex items-center gap-2 rounded-full border bg-surface px-3.5 py-1.5 text-xs font-medium shadow-[var(--node-shadow)]',
          tone,
        )}
        role="status"
        aria-live="polite"
        data-testid="run-status"
      >
        <Icon
          className={cn('h-3.5 w-3.5', (s === 'RUNNING' || s === 'QUEUED' || s === 'WAITING_FOR_PROVIDER') && 'animate-spin')}
          aria-hidden
        />
        <span>{text}</span>
        {exec.isDemo ? <Badge tone="waiting">demo</Badge> : null}
        {s === 'WAITING_FOR_APPROVAL' ? (
          <Link to={`/executions/${exec.id}`} className="rounded-full bg-warning/15 px-2 py-0.5 font-semibold hover:bg-warning/25">
            Review
          </Link>
        ) : null}
      </div>
    </Panel>
  );
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
}

function SettingsDialog({ open, onOpenChange, readOnly }: { open: boolean; onOpenChange: (v: boolean) => void; readOnly: boolean }) {
  const settings = useEditor((s) => s.settings);
  const setSettings = useEditor((s) => s.setSettings);
  const [draft, setDraft] = useState(settings);
  useEffect(() => {
    if (open) setDraft(settings);
  }, [open, settings]);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Workflow settings"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={readOnly}
            onClick={() => {
              setSettings(draft);
              onOpenChange(false);
            }}
          >
            Apply
          </Button>
        </>
      }
    >
      <fieldset disabled={readOnly} className="space-y-4">
        <Field
          label="When a scheduled run starts while another run is active"
          htmlFor="ws-overlap"
          help="Skipping is safest: the skipped slot is recorded with a reason."
        >
          <Select
            id="ws-overlap"
            value={draft.overlapPolicy}
            onChange={(e) => setDraft({ ...draft, overlapPolicy: e.target.value as 'skip' | 'queue' })}
          >
            <option value="skip">Skip the new run</option>
            <option value="queue">Queue it until the active run finishes</option>
          </Select>
        </Field>
        <Field label="Default timezone" htmlFor="ws-tz">
          <Input id="ws-tz" value={draft.timezone} onChange={(e) => setDraft({ ...draft, timezone: e.target.value })} />
        </Field>
        <Field label="Max estimated cost per execution (USD)" htmlFor="ws-cost" help="Empty = use the global budget. Real mode only.">
          <Input
            id="ws-cost"
            type="number"
            min={0}
            step={0.01}
            value={draft.maxCostPerExecution ?? ''}
            onChange={(e) => setDraft({ ...draft, maxCostPerExecution: e.target.value === '' ? null : Number(e.target.value) })}
          />
        </Field>
        <Field label="Execution timeout (minutes)" htmlFor="ws-timeout">
          <Input
            id="ws-timeout"
            type="number"
            min={1}
            max={1440}
            value={draft.executionTimeoutMinutes}
            onChange={(e) => setDraft({ ...draft, executionTimeoutMinutes: Number(e.target.value) || 120 })}
          />
        </Field>
      </fieldset>
    </Dialog>
  );
}

function BuilderInner({ workflow }: { workflow: WorkflowDetail }) {
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const readOnly = !canEdit;
  const { data: settingsData } = useSettings();
  const demoMode = settingsData?.mode.demoMode ?? true;
  const [params, setParams] = useSearchParams();
  const rf = useReactFlow();
  const theme = useUi((s) => s.theme);
  const wrapper = useRef<HTMLDivElement>(null);

  const nodes = useEditor((s) => s.nodes);
  const edges = useEditor((s) => s.edges);
  const dirty = useEditor((s) => s.dirty);
  const canUndo = useEditor((s) => s.past.length > 0);
  const canRedo = useEditor((s) => s.future.length > 0);
  const ed = useEditor.getState;

  const [name, setName] = useState(workflow.name);
  const [nameDirty, setNameDirty] = useState(false);
  const [leftW, setLeftW] = useState(260);
  const [rightW, setRightW] = useState(380);
  const [bottomH, setBottomH] = useState(240);
  const [bottomOpen, setBottomOpen] = useState(true);
  const sizeAtStart = useRef(0);
  const [paletteOpen, setPaletteOpen] = useState(true);
  const [minimap, setMinimap] = useState(readMinimapPref);
  const [fullscreen, setFullscreen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmPublic, setConfirmPublic] = useState(false);
  const [executionId, setExecutionId] = useState<string | null>(params.get('execution'));
  const [liveLogs, setLiveLogs] = useState<ExecutionLog[]>([]);
  const importRef = useRef<HTMLInputElement>(null);

  usePageTitle(workflow.name, [{ label: 'Workflows', to: '/workflows' }]);

  const selected = nodes.filter((n) => n.selected);
  const selectedNode = selected.length === 1 ? selected[0]! : null;

  // Latest execution on first load, to show node statuses.
  useQuery({
    queryKey: ['workflow-latest-exec', workflow.id],
    queryFn: async () => {
      const r = await api.get<{ items: { id: string }[] }>(`/workflows/${workflow.id}/executions`);
      if (!executionId && r.items[0]) setExecutionId(r.items[0].id);
      return r.items[0]?.id ?? null;
    },
  });

  const exec = useQuery({
    queryKey: ['execution', executionId],
    queryFn: () => api.get<ExecutionDetail>(`/executions/${executionId}`),
    enabled: Boolean(executionId),
  });
  useEffect(() => {
    if (!exec.data) return;
    const states: Record<string, RunState> = {};
    for (const n of exec.data.nodes)
      states[n.nodeId] = {
        status: n.status,
        progress: n.progress,
        error: n.errorMessage,
        durationMs: n.durationMs,
        detail: n.statusDetail ?? null,
        retryAt: n.retryAt ?? null,
      };
    ed().setRunStates(states, exec.data.id);
  }, [exec.data, ed]);

  const running = exec.data ? !TERMINAL_EXECUTION_STATUSES.includes(exec.data.status) : false;

  // View flags read by nodes and edges.
  useEffect(() => {
    useEditor.setState({ editable: !readOnly });
  }, [readOnly]);
  useEffect(() => {
    useEditor.setState({ executionActive: running });
  }, [running]);

  useEventStream<ExecutionEvent | { type: 'snapshot' }>(executionId && running ? `/executions/${executionId}/events` : null, (ev) => {
    if (ev.type === 'node.status')
      ed().patchRunState(ev.nodeId, {
        status: ev.status,
        error: ev.errorMessage ?? null,
        durationMs: ev.durationMs ?? null,
        detail: ev.detail ?? null,
        retryAt: ev.retryAt ?? null,
        ...(ev.status !== 'RUNNING' ? { message: null } : {}),
      });
    else if (ev.type === 'node.progress')
      ed().patchRunState(ev.nodeId, { status: 'RUNNING', progress: ev.progress, message: ev.message ?? null });
    else if (ev.type === 'log')
      setLiveLogs((l) => [
        ...l.slice(-999),
        { id: `${ev.at}-${l.length}`, nodeId: ev.nodeId ?? null, level: ev.level, message: ev.message, metadata: null, timestamp: ev.at },
      ]);
    else if (ev.type === 'execution.status') {
      void qc.invalidateQueries({ queryKey: ['execution', ev.executionId] });
      if (TERMINAL_EXECUTION_STATUSES.includes(ev.status)) {
        void qc.invalidateQueries({ queryKey: ['execution-logs', ev.executionId] });
        void qc.invalidateQueries({ queryKey: ['workflow-executions', workflow.id] });
        if (ev.status === 'SUCCESS') toast.success('Execution finished successfully');
      }
    }
  });

  // ---- persistence
  const save = useMutation({
    mutationFn: () =>
      api.put<SaveWorkflowResponse>(`/workflows/${workflow.id}`, {
        ...(nameDirty ? { name: name.trim() || workflow.name } : {}),
        definition: ed().toDefinition(),
      }),
    onSuccess: (r) => {
      ed().markSaved();
      setNameDirty(false);
      ed().setIssues(r.validation.issues);
      qc.setQueryData(['workflow', workflow.id], (old: WorkflowDetail | undefined) =>
        old ? { ...old, ...r.workflow, definition: old.definition } : old,
      );
      void qc.invalidateQueries({ queryKey: ['workflows'] });
      const errs = r.validation.issues.filter((i) => i.severity === 'error').length;
      if (r.activeVersionUpdated) toast.success('Saved — the active schedule now runs this version');
      else if (workflow.status === 'ACTIVE' && errs)
        toast.warning('Saved as draft. The active version keeps running until the errors are fixed.');
      else toast.success(errs ? `Saved with ${errs} validation error(s)` : 'Saved');
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const validate = useMutation({
    mutationFn: () => api.post<ValidationResult>(`/workflows/${workflow.id}/validate`, ed().toDefinition()),
    onSuccess: (r) => {
      ed().setIssues(r.issues);
      if (r.valid) toast.success(r.issues.length ? `Valid with ${r.issues.length} warning(s)` : 'Workflow is valid');
      else toast.error(`${r.issues.filter((i) => i.severity === 'error').length} validation error(s)`);
      setBottomOpen(true);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const execute = useMutation({
    mutationFn: async () => {
      if (dirty || nameDirty) await save.mutateAsync();
      const v = await api.post<ValidationResult>(`/workflows/${workflow.id}/validate`, {});
      ed().setIssues(v.issues);
      if (!v.valid) throw new Error('Fix the validation errors before executing');
      return api.post<{ execution: { id: string } }>(`/workflows/${workflow.id}/execute`, { requestId: crypto.randomUUID() });
    },
    onSuccess: (r) => {
      setLiveLogs([]);
      ed().setRunStates({}, r.execution.id);
      setExecutionId(r.execution.id);
      params.set('execution', r.execution.id);
      setParams(params, { replace: true });
      setBottomOpen(true);
      toast.info(demoMode ? 'Execution started (demo mode — no external calls)' : 'Execution started');
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const cancel = useMutation({
    mutationFn: () => api.post(`/executions/${executionId}/cancel`),
    onSuccess: () => toast.info('Cancellation requested'),
    onError: (e) => toast.error(errorMessage(e)),
  });

  const activation = useMutation({
    mutationFn: async (activate: boolean) => {
      if (activate && (dirty || nameDirty)) await save.mutateAsync();
      return api.post<{ workflow: WorkflowDetail }>(`/workflows/${workflow.id}/${activate ? 'activate' : 'deactivate'}`);
    },
    onSuccess: async (_r, activate) => {
      toast.success(activate ? 'Workflow activated' : 'Workflow deactivated');
      await qc.invalidateQueries({ queryKey: ['workflow', workflow.id] });
      void qc.invalidateQueries({ queryKey: ['workflows'] });
    },
    onError: (e) => {
      if (e instanceof ApiError && Array.isArray(e.details)) {
        ed().setIssues(e.details as ValidationIssue[]);
        setBottomOpen(true);
      }
      toast.error(errorMessage(e));
    },
  });

  const publicUpload = useMemo(
    () => nodes.some((n) => n.type === 'publish.youtube' && n.data.config.privacyStatus === 'public' && !n.data.disabled),
    [nodes],
  );

  const requestActivate = (v: boolean) => {
    if (v && publicUpload && !demoMode) setConfirmPublic(true);
    else activation.mutate(v);
  };

  // ---- canvas interactions
  const layoutNodes = () =>
    ed().nodes.map((n) => ({ id: n.id, position: n.position, width: n.measured?.width, height: n.measured?.height }));

  const addAtCenter = useCallback(
    (type: string) => {
      if (readOnly) return;
      const rect = wrapper.current?.getBoundingClientRect();
      const pos = rf.screenToFlowPosition({
        x: (rect?.left ?? 0) + (rect?.width ?? 800) / 2,
        y: (rect?.top ?? 0) + (rect?.height ?? 600) / 2,
      });
      // Place it at the centre of the view, nudged to the nearest spot that does not cover another node.
      const free = findFreePosition(layoutNodes(), { x: pos.x - NODE_WIDTH / 2, y: pos.y - NODE_HEIGHT / 2 });
      const id = ed().addNode(type, free);
      if (!id) toast.error(`Only one ${getNodeDefinition(type)?.displayName ?? type} is allowed per workflow`);
    },
    // layoutNodes reads the store directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rf, readOnly, ed],
  );

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    if (readOnly) return;
    const type = e.dataTransfer.getData(DRAG_MIME);
    if (!type) return;
    const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const snapped = { x: Math.round((pos.x - NODE_WIDTH / 2) / 20) * 20, y: Math.round((pos.y - NODE_HEIGHT / 2) / 20) * 20 };
    if (!ed().addNode(type, snapped)) toast.error('Only one node of this type is allowed per workflow');
  };

  /** Visible canvas size (minus fit padding); the tidy layout wraps rows to fit it at the largest zoom. */
  const viewport = () => {
    const el = wrapper.current;
    return { width: (el?.clientWidth ?? 1200) * (1 - FIT_OPTIONS.padding), height: (el?.clientHeight ?? 700) * (1 - FIT_OPTIONS.padding) };
  };

  const tidy = useCallback(() => {
    if (readOnly) return;
    ed().autoLayout({ viewport: viewport() });
    setTimeout(() => void rf.fitView(FIT_OPTIONS), 50);
  }, [readOnly, ed, rf]);

  // Legacy layouts (made for the smaller node size) are tidied once on open if nodes would overlap.
  // This only changes the view; nothing is saved unless the user saves.
  useEffect(() => {
    const t = setTimeout(() => {
      if (hasOverlaps(layoutNodes())) {
        ed().autoLayout({ viewport: viewport(), silent: true });
        setTimeout(() => void rf.fitView(FIT_OPTIONS), 50);
      }
    }, 120);
    return () => clearTimeout(t);
    // Run once per opened workflow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- full-screen canvas (CSS overlay + browser full screen where allowed)
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
  const toggleFullscreen = useCallback((next?: boolean) => {
    const want = next ?? !fullscreenRef.current;
    // Called directly from the click/key handler: browsers only allow full screen inside a user gesture.
    // If the browser refuses, the CSS overlay alone still gives a full-window canvas.
    if (want && !document.fullscreenElement && document.fullscreenEnabled) {
      void document.documentElement.requestFullscreen().catch(() => undefined);
    }
    if (!want && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    setFullscreen(want);
  }, []);
  useEffect(() => {
    // Leaving browser full screen (Esc / F11) also leaves the canvas overlay.
    const onChange = () => {
      if (!document.fullscreenElement) setFullscreen(false);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, []);
  useEffect(() => {
    const t = setTimeout(() => void rf.fitView(FIT_OPTIONS), 80);
    return () => clearTimeout(t);
  }, [fullscreen, rf]);

  const toggleMinimap = useCallback(() => {
    setMinimap((v) => {
      try {
        localStorage.setItem(MINIMAP_KEY, v ? 'hidden' : 'shown');
      } catch {
        /* storage unavailable */
      }
      return !v;
    });
  }, []);

  // ---- keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 's') {
        e.preventDefault();
        if (!readOnly) save.mutate();
        return;
      }
      if (isTyping(e.target)) return;
      // View shortcuts (available to every role).
      if (!mod && !e.altKey) {
        if (k === 'escape' && fullscreen && !document.querySelector('[role="dialog"]')) {
          toggleFullscreen(false);
          return;
        }
        if (e.shiftKey && (e.code === 'Digit1' || k === '!')) {
          e.preventDefault();
          void rf.fitView(FIT_OPTIONS);
          return;
        }
        if (!e.shiftKey && k === 'f') {
          toggleFullscreen();
          return;
        }
        if (!e.shiftKey && k === 'm') {
          toggleMinimap();
          return;
        }
        if (k === '+' || k === '=') {
          void rf.zoomIn({ duration: 150 });
          return;
        }
        if (k === '-' || k === '_') {
          void rf.zoomOut({ duration: 150 });
          return;
        }
        if (e.shiftKey && k === 't') {
          tidy();
          return;
        }
      }
      if (readOnly) return;
      if (mod && k === 'z' && !e.shiftKey) {
        e.preventDefault();
        ed().undo();
      } else if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) {
        e.preventDefault();
        ed().redo();
      } else if (mod && k === 'c') ed().copySelected();
      else if (mod && k === 'v') ed().paste();
      else if (mod && k === 'd') {
        e.preventDefault();
        ed().duplicateSelected();
      } else if (k === 'delete' || k === 'backspace') {
        e.preventDefault();
        ed().deleteSelected();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readOnly, save, ed, rf, fullscreen, toggleFullscreen, toggleMinimap, tidy]);

  // ---- unsaved-changes guard
  useEffect(() => {
    const onBefore = (e: BeforeUnloadEvent) => {
      if (useEditor.getState().dirty) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBefore);
    return () => window.removeEventListener('beforeunload', onBefore);
  }, []);

  const onImportFile = async (file: File) => {
    try {
      const parsed = workflowExportSchema.safeParse(JSON.parse(await file.text()));
      if (!parsed.success) throw new Error('Not a valid workflow export file');
      const unknown = parsed.data.workflow.definition.nodes.filter((n) => !getNodeDefinition(n.type));
      if (unknown.length) throw new Error(`Unknown node types: ${unknown.map((n) => n.type).join(', ')}`);
      ed().replaceDefinition({
        ...parsed.data.workflow.definition,
        nodes: parsed.data.workflow.definition.nodes.map((n) => ({ ...n, data: { ...n.data, credentialId: null } })),
      });
      toast.success('Imported into the draft. Re-select credentials, then save.');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const isActive = workflow.status === 'ACTIVE';

  return (
    <div className={cn('flex h-full flex-col bg-bg', fullscreen && 'fixed inset-0 z-40')} data-fullscreen={fullscreen || undefined}>
      {/* Toolbar */}
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-surface px-3">
        <Link to="/workflows" className="rounded-lg p-1.5 text-muted hover:bg-surface-2 hover:text-fg" aria-label="Back to workflows">
          <ChevronLeft className="h-4 w-4" />
        </Link>
        {!readOnly ? (
          <Tooltip content={paletteOpen ? 'Hide node library' : 'Show node library'}>
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={() => setPaletteOpen((v) => !v)}
              aria-label={paletteOpen ? 'Hide node library' : 'Show node library'}
              aria-pressed={paletteOpen}
            >
              {paletteOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}
            </Button>
          </Tooltip>
        ) : null}
        <div className="flex min-w-0 flex-col justify-center">
          <input
            value={name}
            disabled={readOnly}
            aria-label="Workflow name"
            maxLength={120}
            onChange={(e) => {
              setName(e.target.value);
              setNameDirty(true);
            }}
            className="h-7 w-48 rounded-md border border-transparent bg-transparent px-1.5 text-[15px] font-semibold hover:border-line focus:border-accent focus:outline-none md:w-72"
          />
          <div className="flex items-center gap-2 px-1.5 text-[11px] leading-none text-faint">
            {dirty || nameDirty ? (
              <span className="flex items-center gap-1 text-warning">
                <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden /> Unsaved changes
              </span>
            ) : (
              <span>Saved {relativeTime(workflow.updatedAt)}</span>
            )}
            {workflow.activeVersion ? <span className="hidden xl:inline">· active v{workflow.activeVersion.version}</span> : null}
          </div>
        </div>
        {workflow.isDemo ? <Badge tone="waiting">demo</Badge> : null}

        <div className="ml-auto flex items-center gap-1">
          <Tooltip
            content={
              <span>
                Undo <Kbd>Ctrl Z</Kbd>
              </span>
            }
          >
            <Button size="icon-sm" variant="ghost" disabled={!canUndo || readOnly} onClick={() => ed().undo()} aria-label="Undo">
              <Undo2 className="h-4 w-4" />
            </Button>
          </Tooltip>
          <Tooltip
            content={
              <span>
                Redo <Kbd>Ctrl Y</Kbd>
              </span>
            }
          >
            <Button size="icon-sm" variant="ghost" disabled={!canRedo || readOnly} onClick={() => ed().redo()} aria-label="Redo">
              <Redo2 className="h-4 w-4" />
            </Button>
          </Tooltip>
          <Tooltip content="Workflow settings">
            <Button size="icon-sm" variant="ghost" onClick={() => setSettingsOpen(true)} aria-label="Workflow settings">
              <Settings2 className="h-4 w-4" />
            </Button>
          </Tooltip>
          <Tooltip content="Export JSON (credentials and secrets are removed)">
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={() =>
                void api
                  .get(`/workflows/${workflow.id}/export`)
                  .then((d) => downloadJson(`${workflow.name.replace(/[^A-Za-z0-9_-]+/g, '-')}.workflow.json`, d))
                  .catch((e) => toast.error(errorMessage(e)))
              }
              aria-label="Export workflow"
            >
              <Download className="h-4 w-4" />
            </Button>
          </Tooltip>
          <Tooltip content="Import JSON into this draft">
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={readOnly}
              onClick={() => importRef.current?.click()}
              aria-label="Import workflow JSON"
            >
              <Upload className="h-4 w-4" />
            </Button>
          </Tooltip>
          <input
            ref={importRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.[0]) void onImportFile(e.target.files[0]);
              e.target.value = '';
            }}
          />
          <div className="mx-1 h-5 w-px bg-line" />
          <Button size="sm" variant="ghost" onClick={() => validate.mutate()} loading={validate.isPending}>
            <CheckCircle2 className="h-3.5 w-3.5" /> Validate
          </Button>
          {!readOnly ? (
            <Button size="sm" onClick={() => save.mutate()} loading={save.isPending} disabled={!dirty && !nameDirty}>
              <Save className="h-3.5 w-3.5" /> Save
            </Button>
          ) : null}
          {running ? (
            <Button size="sm" variant="danger" onClick={() => cancel.mutate()} loading={cancel.isPending} disabled={readOnly}>
              <Square className="h-3.5 w-3.5" /> Stop
            </Button>
          ) : (
            <Button
              size="md"
              variant="primary"
              className="h-8 px-3 text-[13px]"
              onClick={() => execute.mutate()}
              loading={execute.isPending}
              disabled={readOnly}
              data-testid="execute-workflow"
            >
              <Play className="h-3.5 w-3.5 fill-current" /> Execute workflow
            </Button>
          )}
          <div className="ml-2 flex items-center gap-2 border-l border-line pl-3">
            <Switch
              checked={isActive}
              disabled={readOnly || activation.isPending}
              onCheckedChange={requestActivate}
              label={isActive ? 'Active' : 'Inactive'}
            />
          </div>
        </div>
      </div>

      {isActive && workflow.schedule?.enabled ? (
        <div className="flex items-center gap-2 border-b border-line bg-surface px-4 py-1.5 text-xs text-muted">
          <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden />
          Scheduled: {workflow.schedule.description} · next run {relativeTime(workflow.schedule.nextRunAt)} ({workflow.schedule.timezone})
          {workflow.upcomingRuns.length > 1 ? (
            <span className="text-faint">
              · then{' '}
              {workflow.upcomingRuns
                .slice(1)
                .map((r) => new Date(r).toLocaleString())
                .join(', ')}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        {!readOnly && paletteOpen ? (
          <>
            <aside className="shrink-0 bg-surface" style={{ width: leftW }} aria-label="Node library">
              <NodePalette onAdd={addAtCenter} />
            </aside>
            <ResizeHandle
              direction="horizontal"
              label="Resize node library"
              onResize={(d, phase) => {
                if (phase === 'start') sizeAtStart.current = leftW;
                else setLeftW(clamp(sizeAtStart.current + d, 200, 420));
              }}
            />
          </>
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col">
          <div
            ref={wrapper}
            className="min-h-0 flex-1"
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
            }}
            onDrop={onDrop}
          >
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onNodesChange={readOnly ? undefined : (c) => ed().onNodesChange(c)}
              onEdgesChange={readOnly ? undefined : (c) => ed().onEdgesChange(c)}
              onConnect={readOnly ? undefined : (c) => ed().onConnect(c)}
              deleteKeyCode={null}
              nodesDraggable={!readOnly}
              nodesConnectable={!readOnly}
              snapToGrid
              snapGrid={[20, 20]}
              fitView
              fitViewOptions={FIT_OPTIONS}
              minZoom={0.1}
              maxZoom={2}
              defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
              connectionLineType={ConnectionLineType.SmoothStep}
              connectionLineStyle={CONNECTION_LINE_STYLE}
              connectionRadius={28}
              colorMode={theme}
            >
              <Background variant={BackgroundVariant.Dots} gap={22} size={1.6} color="var(--grid-dot)" />
              {exec.data && executionId === exec.data.id ? <RunStatusPill exec={exec.data} total={nodes.length} /> : null}
              <CanvasControls
                minimap={minimap}
                onToggleMinimap={toggleMinimap}
                fullscreen={fullscreen}
                onToggleFullscreen={() => toggleFullscreen()}
                onTidy={tidy}
                canTidy={!readOnly && nodes.length > 1}
              />
              {minimap ? (
                <MiniMap
                  pannable
                  zoomable
                  position="bottom-right"
                  className="!m-4"
                  style={{ width: 176, height: 116 }}
                  ariaLabel="Workflow minimap"
                  nodeBorderRadius={10}
                  nodeStrokeWidth={0}
                  bgColor="var(--surface)"
                  maskColor="color-mix(in srgb, var(--canvas) 70%, transparent)"
                  nodeColor={(n) => {
                    const st = useEditor.getState();
                    const status = nodeDisplayStatus(n.type, st.runStates[n.id], st.executionActive);
                    if (status !== 'IDLE' && status !== 'PENDING') return STATUS_META[status].color;
                    const def = getNodeDefinition(n.type ?? '');
                    return def ? CATEGORY_COLORS[def.category as NodeCategory] : 'var(--surface-3)';
                  }}
                />
              ) : null}
            </ReactFlow>
          </div>
          <ResizeHandle
            direction="vertical"
            label="Resize execution panel"
            onResize={(d, phase) => {
              if (phase === 'start') sizeAtStart.current = bottomH;
              else {
                setBottomOpen(true);
                setBottomH(clamp(sizeAtStart.current - d, 120, 600));
              }
            }}
          />
          <div className="shrink-0" style={{ height: bottomOpen ? bottomH : 40 }}>
            <ExecutionPanel
              workflowId={workflow.id}
              executionId={executionId}
              liveLogs={liveLogs}
              selectedNodeId={selectedNode?.id ?? null}
              open={bottomOpen}
              onToggle={() => setBottomOpen((v) => !v)}
              onSelectExecution={(id) => {
                setLiveLogs([]);
                setExecutionId(id);
              }}
            />
          </div>
        </div>

        {selectedNode ? (
          <>
            <ResizeHandle
              direction="horizontal"
              label="Resize configuration panel"
              onResize={(d, phase) => {
                if (phase === 'start') sizeAtStart.current = rightW;
                else setRightW(clamp(sizeAtStart.current - d, 300, 640));
              }}
            />
            <aside className="shrink-0 bg-surface" style={{ width: rightW }}>
              <ConfigPanel
                node={selectedNode}
                readOnly={readOnly}
                demoMode={demoMode}
                nodeExecution={exec.data?.nodes.find((n) => n.nodeId === selectedNode.id) ?? null}
                onClose={() => useEditor.setState((s) => ({ nodes: s.nodes.map((n) => ({ ...n, selected: false })) }))}
              />
            </aside>
          </>
        ) : null}
      </div>

      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} readOnly={readOnly} />
      <ConfirmDialog
        open={confirmPublic}
        onOpenChange={setConfirmPublic}
        title="Activate public publishing?"
        description="This workflow uploads videos to YouTube as PUBLIC on every scheduled run, using real API credits. Public uploads from unverified API projects are locked to private by YouTube."
        confirmLabel="Activate"
        danger
        confirmText="PUBLISH PUBLICLY"
        loading={activation.isPending}
        onConfirm={() => {
          setConfirmPublic(false);
          activation.mutate(true);
        }}
      />
    </div>
  );
}

export default function Builder() {
  const { id } = useParams();
  const load = useEditor((s) => s.load);
  const loadedId = useEditor((s) => s.workflowId);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['workflow', id],
    queryFn: () => api.get<WorkflowDetail>(`/workflows/${id}`),
    enabled: Boolean(id),
  });
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (data && (loadedId !== data.id || !ready)) {
      load(data.id, data.definition);
      setReady(true);
    }
    // Only (re)load the draft when navigating to a different workflow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.id]);

  usePageTitle(data?.name ?? 'Workflow', [{ label: 'Workflows', to: '/workflows' }]);
  if (isLoading) return <LoadingBlock />;
  if (error || !data) return <ErrorBlock error={error ?? new Error('Workflow not found')} onRetry={() => void refetch()} />;
  if (!ready || loadedId !== data.id) return <LoadingBlock />;
  return (
    <ReactFlowProvider>
      <BuilderInner key={data.id} workflow={data} />
    </ReactFlowProvider>
  );
}
