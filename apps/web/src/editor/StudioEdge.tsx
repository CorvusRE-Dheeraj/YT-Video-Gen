import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, Position, type EdgeProps } from '@xyflow/react';
import { X } from 'lucide-react';
import { memo } from 'react';
import { edgeState } from './edge-state';
import { useEditor } from './store';

function StudioEdgeInner({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  label,
  selected,
}: EdgeProps) {
  const sourceStatus = useEditor((s) => s.runStates[source]?.status);
  const targetStatus = useEditor((s) => s.runStates[target]?.status);
  const editable = useEditor((s) => s.editable);
  const state = edgeState(sourceStatus, targetStatus);

  // Orthogonal routing with rounded corners. Backward links (e.g. wrapped rows) are
  // routed through the gap between rows instead of cutting diagonally across nodes.
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition: sourcePosition ?? Position.Right,
    targetX: targetX - 4,
    targetY,
    targetPosition: targetPosition ?? Position.Left,
    borderRadius: 16,
    offset: 28,
  });

  // The delete button appears once the edge is selected (click), above the line, so the
  // click that selects an edge can never land on the button and delete it by accident.
  const showDelete = editable && selected;
  return (
    <g className={`studio-edge studio-edge--${state}`}>
      <BaseEdge id={id} path={path} interactionWidth={26} />
      {/* Arrowhead into the target handle */}
      <path
        d={`M ${targetX - 13} ${targetY - 5.5} L ${targetX - 5} ${targetY} L ${targetX - 13} ${targetY + 5.5}`}
        className="studio-edge__arrow"
        fill="none"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {state === 'active' ? (
        <circle r={4} className="studio-edge__pulse">
          <animateMotion dur="1.1s" repeatCount="indefinite" path={path} />
        </circle>
      ) : null}
      {label || showDelete ? (
        <EdgeLabelRenderer>
          {label ? (
            <span
              className="nodrag nopan pointer-events-auto absolute rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] font-semibold text-muted shadow-sm"
              style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
            >
              {String(label)}
            </span>
          ) : null}
          {showDelete ? (
            <div
              className="nodrag nopan pointer-events-auto absolute"
              style={{ transform: `translate(-50%, -100%) translate(${labelX}px, ${labelY - (label ? 16 : 10)}px)` }}
            >
              <button
                type="button"
                aria-label="Delete connection"
                title="Delete connection"
                onClick={(e) => {
                  e.stopPropagation();
                  useEditor.getState().removeEdge(id);
                }}
                className="flex h-6 w-6 items-center justify-center rounded-full border border-line bg-surface text-muted shadow-sm transition-colors hover:border-danger hover:bg-danger hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}
        </EdgeLabelRenderer>
      ) : null}
    </g>
  );
}

export const StudioEdge = memo(StudioEdgeInner);
