import { Handle, NodeToolbar, Position, type NodeProps } from '@xyflow/react';
import { credentialSpecFor, getNodeDefinition, type NodeCategory } from '@studio/node-registry';
import type { NodeStatus } from '@studio/shared';
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Clock,
  Copy,
  Hand,
  Hourglass,
  KeyRound,
  LifeBuoy,
  Loader2,
  PauseCircle,
  Power,
  RotateCw,
  SkipForward,
  Trash2,
  XCircle,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CATEGORY_COLORS, NodeIcon } from '../components/node-icon';
import { cn, formatDuration } from '../lib/format';
import { useEditor, type RunState, type StudioNode } from './store';

/**
 * What a node shows. APPROVAL = an approval node waiting for a human decision. RETRYING /
 * WAITING_PROVIDER = a delayed retry (transient error / provider busy). RUNNING_FALLBACK /
 * SUCCESS_FALLBACK = substitute media was used instead of the chosen provider.
 */
export type NodeDisplayStatus = NodeStatus | 'APPROVAL' | 'RETRYING' | 'WAITING_PROVIDER' | 'RUNNING_FALLBACK' | 'SUCCESS_FALLBACK';

export function nodeDisplayStatus(type: string | undefined, run: RunState | undefined, executionActive: boolean): NodeDisplayStatus {
  if (!run) return executionActive ? 'PENDING' : 'IDLE';
  if (run.status === 'WAITING' && type === 'logic.approval') return 'APPROVAL';
  if (run.detail === 'waiting_for_provider' && (run.status === 'PENDING' || run.status === 'RUNNING')) return 'WAITING_PROVIDER';
  if (run.detail === 'retrying' && run.status === 'PENDING') return 'RETRYING';
  if (run.detail === 'using_fallback' && run.status === 'RUNNING') return 'RUNNING_FALLBACK';
  if (run.detail === 'using_fallback' && run.status === 'SUCCESS') return 'SUCCESS_FALLBACK';
  return run.status;
}

/** Spinner/progress states (the node is actively working). */
const ACTIVE_DISPLAY = new Set<NodeDisplayStatus>(['RUNNING', 'RUNNING_FALLBACK']);

export const STATUS_META: Record<NodeDisplayStatus, { label: string; color: string; icon: LucideIcon | null }> = {
  IDLE: { label: '', color: 'var(--line-strong)', icon: null },
  PENDING: { label: 'Pending', color: 'var(--faint)', icon: Clock },
  RUNNING: { label: 'Running', color: 'var(--info)', icon: Loader2 },
  RETRYING: { label: 'Retrying', color: 'var(--warning)', icon: RotateCw },
  WAITING_PROVIDER: { label: 'Waiting for provider', color: 'var(--waiting)', icon: Hourglass },
  RUNNING_FALLBACK: { label: 'Using fallback media', color: 'var(--info)', icon: Loader2 },
  SUCCESS_FALLBACK: { label: 'Succeeded · fallback media', color: 'var(--success)', icon: LifeBuoy },
  WAITING: { label: 'Waiting', color: 'var(--waiting)', icon: PauseCircle },
  APPROVAL: { label: 'Approval required', color: 'var(--warning)', icon: Hand },
  SUCCESS: { label: 'Succeeded', color: 'var(--success)', icon: CheckCircle2 },
  FAILED: { label: 'Failed', color: 'var(--danger)', icon: XCircle },
  SKIPPED: { label: 'Skipped', color: 'var(--faint)', icon: SkipForward },
  CANCELLED: { label: 'Cancelled', color: 'var(--faint)', icon: Ban },
};

/** Node-specific wording: for the Gemini node a fallback is another model, not substitute media. */
const TYPE_LABELS: Record<string, Partial<Record<NodeDisplayStatus, string>>> = {
  'ai.gemini': {
    RETRYING: 'Retrying Gemini',
    RUNNING_FALLBACK: 'Using fallback model',
    SUCCESS_FALLBACK: 'Succeeded · fallback model',
  },
};

export function statusMeta(type: string | undefined, status: NodeDisplayStatus): { label: string; color: string; icon: LucideIcon | null } {
  const meta = STATUS_META[status];
  const label = type ? TYPE_LABELS[type]?.[status] : undefined;
  return label ? { ...meta, label } : meta;
}

function ToolbarButton({
  label,
  onClick,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        'flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-3 hover:text-fg',
        danger && 'hover:bg-danger/15 hover:text-danger',
      )}
    >
      {children}
    </button>
  );
}

function StudioNodeViewInner({ id, type, data, selected }: NodeProps<StudioNode>) {
  const def = getNodeDefinition(type);
  const run = useEditor((s) => s.runStates[id]);
  const executionActive = useEditor((s) => s.executionActive);
  const executionId = useEditor((s) => s.activeExecutionId);
  const editable = useEditor((s) => s.editable);
  const issue = useEditor((s) => s.issuesByNode?.[id]);
  const color = def ? CATEGORY_COLORS[def.category as NodeCategory] : '#888';
  const status = nodeDisplayStatus(type, run, executionActive);
  const meta = statusMeta(type, status);
  const needsCredential = Boolean(def && credentialSpecFor(def, data.config)?.requiredInRealMode && !data.credentialId);
  const showFooter = status !== 'IDLE';
  const borderColor =
    status !== 'IDLE' && status !== 'PENDING'
      ? meta.color
      : selected
        ? 'var(--accent)'
        : issue === 'error'
          ? 'var(--danger)'
          : 'var(--line)';
  const StatusGlyph = meta.icon;
  const isTrigger = Boolean(def?.isTrigger);
  const subtitle = data.disabled
    ? 'Disabled · data passes through'
    : ACTIVE_DISPLAY.has(status) && run?.message
      ? run.message
      : !def
        ? 'Unknown node type'
        : data.label
          ? def.displayName
          : def.description;

  return (
    <div
      className={cn(
        'group relative w-[240px] rounded-2xl border-[1.5px] bg-[var(--node-bg)] shadow-[var(--node-shadow)] transition-[border-color,box-shadow,opacity]',
        isTrigger && 'rounded-l-[38px]',
        ACTIVE_DISPLAY.has(status) && 'node-running',
        status === 'APPROVAL' && 'node-attention',
        (status === 'PENDING' || status === 'RETRYING' || status === 'WAITING_PROVIDER') && 'border-dashed',
        data.disabled && 'opacity-55',
        selected && 'ring-4 ring-accent/20',
      )}
      style={{ borderColor }}
      data-testid={`node-${id}`}
      data-status={run?.status ?? 'IDLE'}
      data-display-status={status}
    >
      {editable ? (
        <NodeToolbar isVisible={selected} position={Position.Top} offset={10} className="nodrag nopan">
          <div className="flex items-center gap-0.5 rounded-lg border border-line bg-surface p-0.5 shadow-[var(--node-shadow)]">
            <ToolbarButton
              label={data.disabled ? 'Enable node' : 'Disable node'}
              onClick={() => useEditor.getState().updateNodeData(id, { disabled: !data.disabled })}
            >
              <Power className="h-3.5 w-3.5" />
            </ToolbarButton>
            <ToolbarButton label="Duplicate (Ctrl D)" onClick={() => useEditor.getState().duplicateSelected()}>
              <Copy className="h-3.5 w-3.5" />
            </ToolbarButton>
            <ToolbarButton label="Delete (Del)" danger onClick={() => useEditor.getState().deleteSelected()}>
              <Trash2 className="h-3.5 w-3.5" />
            </ToolbarButton>
          </div>
        </NodeToolbar>
      ) : null}

      {def?.hasInput !== false ? <Handle type="target" position={Position.Left} id="in" aria-label="Input" /> : null}

      <div className="flex items-center gap-3 px-3.5 py-3">
        <div
          className={cn(
            'relative flex h-11 w-11 shrink-0 items-center justify-center',
            isTrigger ? 'rounded-l-[22px] rounded-r-xl' : 'rounded-xl',
          )}
          style={{ background: `color-mix(in srgb, ${color} 16%, transparent)`, color }}
        >
          <NodeIcon name={def?.icon ?? 'Box'} className="h-[22px] w-[22px]" />
          {isTrigger ? (
            <span
              className="absolute -bottom-1 -left-1 flex h-4 w-4 items-center justify-center rounded-full border-2 border-[var(--node-bg)] text-white"
              style={{ background: color }}
              title="Trigger"
            >
              <Zap className="h-2.5 w-2.5" aria-hidden />
            </span>
          ) : null}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold leading-snug text-fg">{data.label || def?.displayName || type}</div>
          <div className="truncate text-[12px] leading-snug text-muted">{subtitle}</div>
        </div>
        {status === 'IDLE' && (needsCredential || issue) ? (
          <div className="flex shrink-0 flex-col items-end gap-1">
            {issue ? (
              <span title="Configuration issue — see Validation">
                <AlertCircle
                  className={cn('h-4 w-4', issue === 'error' ? 'text-danger' : 'text-warning')}
                  aria-label="Configuration issue"
                />
              </span>
            ) : null}
            {needsCredential ? (
              <span title="Credential required in real mode">
                <KeyRound className="h-4 w-4 text-faint" aria-label="Credential required in real mode" />
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Status corner badge */}
      {StatusGlyph && status !== 'PENDING' ? (
        <span
          className="absolute -right-2.5 -top-2.5 flex h-6 w-6 items-center justify-center rounded-full border-2 border-[var(--node-bg)] text-white shadow-sm"
          style={{ background: meta.color }}
          aria-hidden
        >
          <StatusGlyph className={cn('h-3.5 w-3.5', ACTIVE_DISPLAY.has(status) && 'animate-spin')} />
        </span>
      ) : null}

      {showFooter ? (
        <div
          className="flex items-center justify-between gap-2 border-t px-3.5 py-1.5 text-[12px]"
          style={{ borderColor: 'color-mix(in srgb, var(--line) 80%, transparent)' }}
        >
          <span className="flex min-w-0 items-center gap-1.5 font-medium" style={{ color: meta.color }}>
            {StatusGlyph ? (
              <StatusGlyph className={cn('h-3.5 w-3.5 shrink-0', ACTIVE_DISPLAY.has(status) && 'animate-spin')} aria-hidden />
            ) : null}
            <span className="truncate">{meta.label}</span>
          </span>
          {status === 'APPROVAL' && executionId ? (
            <Link
              to={`/executions/${executionId}`}
              className="nodrag nopan shrink-0 rounded-md bg-warning/15 px-2 py-0.5 text-[11px] font-semibold text-warning hover:bg-warning/25"
              onClick={(e) => e.stopPropagation()}
            >
              Review
            </Link>
          ) : (status === 'RETRYING' || status === 'WAITING_PROVIDER') && run?.retryAt ? (
            <span className="shrink-0 tabular-nums text-muted" title="Next attempt">
              next {new Date(run.retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          ) : ACTIVE_DISPLAY.has(status) && typeof run?.progress === 'number' ? (
            <span className="shrink-0 tabular-nums text-muted">{Math.round(run.progress * 100)}%</span>
          ) : run?.durationMs !== null && run?.durationMs !== undefined && !ACTIVE_DISPLAY.has(status) ? (
            <span className="shrink-0 tabular-nums text-muted" title="Execution time">
              {formatDuration(run.durationMs)}
            </span>
          ) : null}
        </div>
      ) : null}
      {ACTIVE_DISPLAY.has(status) && typeof run?.progress === 'number' ? (
        <div
          className="mx-3.5 mb-2 h-1 overflow-hidden rounded-full bg-surface-3"
          role="progressbar"
          aria-valuenow={Math.round(run.progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-info transition-[width]"
            style={{ width: `${Math.max(3, Math.min(100, run.progress * 100))}%` }}
          />
        </div>
      ) : null}
      {status === 'FAILED' && run?.error ? (
        <div
          className="mx-3.5 mb-2.5 line-clamp-2 rounded-md bg-danger/10 px-2 py-1 text-[11.5px] leading-snug text-danger"
          title={run.error}
        >
          {run.error}
        </div>
      ) : null}

      {def && def.outputs.length > 1 ? (
        def.outputs.map((o, i) => (
          <div
            key={o.id}
            className="absolute right-0 flex translate-x-full items-center"
            style={{ top: `${((i + 1) / (def.outputs.length + 1)) * 100}%` }}
          >
            <Handle
              type="source"
              position={Position.Right}
              id={o.id}
              aria-label={`${o.label} output`}
              style={{ position: 'relative', transform: 'translate(-50%, -50%)', top: 0, right: 0 }}
            />
            <span className="-translate-y-1/2 rounded bg-surface-2 px-1 text-[11px] font-medium text-muted">{o.label}</span>
          </div>
        ))
      ) : def && def.outputs.length === 1 ? (
        <Handle type="source" position={Position.Right} id={def.outputs[0]!.id} aria-label="Output" />
      ) : null}
    </div>
  );
}

export const StudioNodeView = memo(StudioNodeViewInner);
