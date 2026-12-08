import { CATEGORY_LABELS, definitionsByCategory, type NodeCategory } from '@studio/node-registry';
import { Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { CATEGORY_COLORS, NodeIcon } from '../components/node-icon';
import { useEditor } from './store';

export const DRAG_MIME = 'application/x-studio-node';

/** Node library. Drag onto the canvas, or click / press Enter to add at the viewport centre. */
export function NodePalette({ onAdd }: { onAdd: (type: string) => void }) {
  const [q, setQ] = useState('');
  const nodes = useEditor((s) => s.nodes);
  const groups = useMemo(() => definitionsByCategory(), []);
  const query = q.trim().toLowerCase();
  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-line p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" aria-hidden />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search nodes…"
            aria-label="Search nodes"
            className="h-9 w-full rounded-lg border border-line bg-surface-2 pl-8 pr-2 text-sm placeholder:text-faint focus:border-accent focus:outline-none"
          />
        </div>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto p-3">
        {(Object.keys(groups) as NodeCategory[]).map((cat) => {
          const defs = groups[cat].filter(
            (d) => !query || d.displayName.toLowerCase().includes(query) || d.description.toLowerCase().includes(query),
          );
          if (!defs.length) return null;
          return (
            <section key={cat}>
              <h3 className="mb-1.5 flex items-center gap-2 px-1 text-[11px] font-semibold uppercase tracking-wider text-faint">
                <span className="h-2 w-2 rounded-full" style={{ background: CATEGORY_COLORS[cat] }} aria-hidden />
                {CATEGORY_LABELS[cat]}
              </h3>
              <ul className="space-y-1">
                {defs.map((d) => {
                  const blocked = Boolean(d.singleton && nodes.some((n) => n.type === d.type));
                  return (
                    <li key={d.type}>
                      <button
                        type="button"
                        draggable={!blocked}
                        disabled={blocked}
                        onDragStart={(e) => {
                          e.dataTransfer.setData(DRAG_MIME, d.type);
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                        onClick={() => onAdd(d.type)}
                        title={blocked ? 'Only one per workflow' : d.description}
                        className="group flex w-full cursor-grab items-center gap-3 rounded-xl border border-transparent px-2 py-2 text-left transition-colors hover:border-line hover:bg-surface-2 active:cursor-grabbing disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <span
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                          style={{
                            background: `color-mix(in srgb, ${CATEGORY_COLORS[cat]} 16%, transparent)`,
                            color: CATEGORY_COLORS[cat],
                          }}
                        >
                          <NodeIcon name={d.icon} className="h-[18px] w-[18px]" />
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate text-[13.5px] font-medium text-fg">{d.displayName}</span>
                          <span className="block truncate text-[11.5px] text-muted">{d.description}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}
