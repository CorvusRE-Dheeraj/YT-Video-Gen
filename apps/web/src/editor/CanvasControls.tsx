import { Panel, useReactFlow, useViewport } from '@xyflow/react';
import { Map as MapIcon, Maximize, Minimize, Minus, Plus, Scan, Wand2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Kbd, Tooltip } from '../components/ui/primitives';
import { cn } from '../lib/format';

function ControlButton({
  label,
  shortcut,
  onClick,
  active,
  disabled,
  children,
}: {
  label: string;
  shortcut?: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip
      side="top"
      content={
        <span className="flex items-center gap-2">
          {label}
          {shortcut ? <Kbd>{shortcut}</Kbd> : null}
        </span>
      }
    >
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          'flex h-8 w-8 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-40',
          active && 'bg-surface-2 text-accent',
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}

export const FIT_OPTIONS = { padding: 0.18, duration: 300, maxZoom: 1.1 } as const;

/** Zoom, fit, tidy, minimap and full-screen controls in one floating bar. */
export function CanvasControls({
  minimap,
  onToggleMinimap,
  fullscreen,
  onToggleFullscreen,
  onTidy,
  canTidy,
}: {
  minimap: boolean;
  onToggleMinimap: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onTidy: () => void;
  canTidy: boolean;
}) {
  const rf = useReactFlow();
  const { zoom } = useViewport();
  return (
    <Panel position="bottom-left" className="!m-4">
      <div
        className="flex items-center gap-0.5 rounded-xl border border-line bg-surface p-1 shadow-[var(--node-shadow)]"
        role="toolbar"
        aria-label="Canvas controls"
      >
        <ControlButton label="Zoom out" shortcut="-" onClick={() => void rf.zoomOut({ duration: 200 })}>
          <Minus className="h-4 w-4" />
        </ControlButton>
        <Tooltip content="Reset zoom to 100%" side="top">
          <button
            type="button"
            onClick={() => void rf.zoomTo(1, { duration: 200 })}
            className="h-8 w-14 rounded-md text-xs font-medium tabular-nums text-muted hover:bg-surface-2 hover:text-fg"
            aria-label={`Zoom ${Math.round(zoom * 100)}%. Reset to 100%`}
            data-testid="zoom-level"
          >
            {Math.round(zoom * 100)}%
          </button>
        </Tooltip>
        <ControlButton label="Zoom in" shortcut="+" onClick={() => void rf.zoomIn({ duration: 200 })}>
          <Plus className="h-4 w-4" />
        </ControlButton>
        <span className="mx-0.5 h-5 w-px bg-line" aria-hidden />
        <ControlButton label="Fit to view" shortcut="Shift 1" onClick={() => void rf.fitView(FIT_OPTIONS)}>
          <Scan className="h-4 w-4" />
        </ControlButton>
        <ControlButton label="Tidy up layout" shortcut="Shift T" onClick={onTidy} disabled={!canTidy}>
          <Wand2 className="h-4 w-4" />
        </ControlButton>
        <ControlButton label={minimap ? 'Hide minimap' : 'Show minimap'} shortcut="M" onClick={onToggleMinimap} active={minimap}>
          <MapIcon className="h-4 w-4" />
        </ControlButton>
        <ControlButton
          label={fullscreen ? 'Exit full screen' : 'Full-screen canvas'}
          shortcut={fullscreen ? 'Esc' : 'F'}
          onClick={onToggleFullscreen}
          active={fullscreen}
        >
          {fullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
        </ControlButton>
      </div>
    </Panel>
  );
}
