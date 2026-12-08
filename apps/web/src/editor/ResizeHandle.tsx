import { useRef } from 'react';
import { cn } from '../lib/format';

/** Draggable splitter. Reports the pointer delta since drag start; keyboard arrows adjust by 16px. */
export function ResizeHandle({
  direction,
  onResize,
  label,
}: {
  direction: 'horizontal' | 'vertical';
  onResize: (delta: number, phase: 'start' | 'move') => void;
  label: string;
}) {
  const start = useRef<number | null>(null);
  const horizontal = direction === 'horizontal';
  return (
    <div
      role="separator"
      aria-orientation={horizontal ? 'vertical' : 'horizontal'}
      aria-label={label}
      tabIndex={0}
      className={cn(
        'group relative z-10 shrink-0 bg-line transition-colors hover:bg-accent focus-visible:bg-accent',
        horizontal ? 'w-px cursor-col-resize' : 'h-px cursor-row-resize',
      )}
      onPointerDown={(e) => {
        start.current = horizontal ? e.clientX : e.clientY;
        onResize(0, 'start');
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (start.current === null) return;
        onResize((horizontal ? e.clientX : e.clientY) - start.current, 'move');
      }}
      onPointerUp={() => (start.current = null)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        const map: Record<string, number> = horizontal ? { ArrowLeft: -step, ArrowRight: step } : { ArrowUp: -step, ArrowDown: step };
        const d = map[e.key];
        if (d !== undefined) {
          e.preventDefault();
          onResize(0, 'start');
          onResize(d, 'move');
        }
      }}
    >
      <span className={cn('absolute', horizontal ? '-left-1.5 -right-1.5 inset-y-0' : '-top-1.5 -bottom-1.5 inset-x-0')} />
    </div>
  );
}
