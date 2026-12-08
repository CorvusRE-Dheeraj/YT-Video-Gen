import dagre from '@dagrejs/dagre';

/** Default node footprint used before React Flow has measured a node. Matches StudioNodeView. */
export const NODE_WIDTH = 240;
export const NODE_HEIGHT = 76;

/** Horizontal gap between ranks and vertical gap between wrapped rows. */
const RANK_GAP = 90;
const NODE_GAP = 56;
const ROW_GAP = 96;
/** Extra height a node gains while it shows a run-status footer. */
const STATUS_FOOTER = 32;

export interface LayoutNode {
  id: string;
  width?: number | undefined;
  height?: number | undefined;
}

export interface LayoutEdge {
  source: string;
  target: string;
}

/**
 * Left-to-right layered layout (dagre). Long pipelines are wrapped into several
 * rows so they stay readable without zooming far out: ranks 0..k-1 form the
 * first row, k..2k-1 the second, and so on. Branches keep their dagre offsets
 * inside a row. Edges between rows are drawn as orthogonal paths through the
 * gap between the rows. Returns top-left positions keyed by node id.
 */
export function layoutGraph(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  opts: { maxRowWidth?: number; viewport?: { width: number; height: number } } = {},
): Record<string, { x: number; y: number }> {
  if (!nodes.length) return {};
  const size = (n: LayoutNode) => ({ w: n.width ?? NODE_WIDTH, h: n.height ?? NODE_HEIGHT });
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'LR', nodesep: NODE_GAP, ranksep: RANK_GAP, marginx: 0, marginy: 0 });
  g.setDefaultEdgeLabel(() => ({}));
  const ids = new Set(nodes.map((n) => n.id));
  for (const n of nodes) {
    const { w, h } = size(n);
    g.setNode(n.id, { width: w, height: h });
  }
  for (const e of edges) if (ids.has(e.source) && ids.has(e.target)) g.setEdge(e.source, e.target);
  dagre.layout(g);

  // Ranks = distinct dagre x columns, left to right.
  const centers = new Map(nodes.map((n) => [n.id, g.node(n.id) as { x: number; y: number }]));
  const columns = [...new Set(nodes.map((n) => Math.round(centers.get(n.id)!.x)))].sort((a, b) => a - b);
  const rankOf = new Map(nodes.map((n) => [n.id, columns.indexOf(Math.round(centers.get(n.id)!.x))]));
  const colWidth = Math.max(...nodes.map((n) => size(n).w));
  let perRow = Number.POSITIVE_INFINITY;
  if (opts.viewport && opts.viewport.width > 0 && opts.viewport.height > 0) {
    perRow = bestRowLength(columns.length, colWidth, (g.graph().height ?? NODE_HEIGHT) + STATUS_FOOTER, opts.viewport);
  } else if (opts.maxRowWidth && opts.maxRowWidth > 0) {
    perRow = Math.max(2, Math.floor((opts.maxRowWidth + RANK_GAP) / (colWidth + RANK_GAP)));
  }

  const topLeft = (n: LayoutNode) => {
    const c = centers.get(n.id)!;
    const { w, h } = size(n);
    return { x: c.x - w / 2, y: c.y - h / 2 };
  };

  if (columns.length <= perRow) {
    return Object.fromEntries(nodes.map((n) => [n.id, snap(topLeft(n))]));
  }

  // Wrap: compute each row's vertical extent in dagre space, then stack rows.
  const rowOf = (id: string) => Math.floor(rankOf.get(id)! / perRow);
  const rows = new Map<number, { minY: number; maxY: number }>();
  for (const n of nodes) {
    const r = rowOf(n.id);
    const p = topLeft(n);
    const ext = rows.get(r) ?? { minY: Infinity, maxY: -Infinity };
    ext.minY = Math.min(ext.minY, p.y);
    ext.maxY = Math.max(ext.maxY, p.y + size(n).h);
    rows.set(r, ext);
  }
  const offsets = new Map<number, number>();
  let y = 0;
  for (const r of [...rows.keys()].sort((a, b) => a - b)) {
    offsets.set(r, y);
    const ext = rows.get(r)!;
    y += ext.maxY - ext.minY + ROW_GAP;
  }
  return Object.fromEntries(
    nodes.map((n) => {
      const r = rowOf(n.id);
      const col = rankOf.get(n.id)! % perRow;
      const p = topLeft(n);
      return [n.id, snap({ x: col * (colWidth + RANK_GAP), y: offsets.get(r)! + (p.y - rows.get(r)!.minY) })];
    }),
  );
}

/**
 * Number of ranks per row that lets the whole graph fit the viewport at the
 * largest zoom (capped at 100%). Ties prefer fewer, longer rows.
 */
export function bestRowLength(ranks: number, colWidth: number, rowHeight: number, viewport: { width: number; height: number }): number {
  if (ranks <= 2) return Math.max(ranks, 1);
  let best = ranks;
  let bestZoom = -1;
  for (let p = ranks; p >= 2; p--) {
    const rows = Math.ceil(ranks / p);
    const width = p * colWidth + (p - 1) * RANK_GAP;
    const height = rows * rowHeight + (rows - 1) * ROW_GAP;
    const zoom = Math.min(1, viewport.width / width, viewport.height / height);
    if (zoom > bestZoom + 0.01) {
      best = p;
      bestZoom = zoom;
    }
  }
  return best;
}

/** True when any two nodes overlap (including a small margin). Used to tidy legacy layouts on load. */
export function hasOverlaps(nodes: (LayoutNode & { position: { x: number; y: number } })[], margin = 16): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    const aw = a.width ?? NODE_WIDTH;
    const ah = a.height ?? NODE_HEIGHT;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      const bw = b.width ?? NODE_WIDTH;
      const bh = b.height ?? NODE_HEIGHT;
      if (
        a.position.x < b.position.x + bw + margin &&
        b.position.x < a.position.x + aw + margin &&
        a.position.y < b.position.y + bh + margin &&
        b.position.y < a.position.y + ah + margin
      )
        return true;
    }
  }
  return false;
}

/**
 * A free spot for a new node near `preferred`: moves down (then right) in grid
 * steps until the node no longer overlaps an existing one.
 */
export function findFreePosition(
  existing: (LayoutNode & { position: { x: number; y: number } })[],
  preferred: { x: number; y: number },
): { x: number; y: number } {
  const start = snap(preferred);
  const probe = (p: { x: number; y: number }) => existing.every((n) => !hasOverlaps([n, { id: '__new__', position: p }]));
  for (let col = 0; col < 6; col++) {
    for (let row = 0; row < 8; row++) {
      const p = { x: start.x + col * (NODE_WIDTH + 40), y: start.y + row * (NODE_HEIGHT + 40) };
      if (probe(p)) return p;
    }
  }
  return start;
}

const GRID = 20;
function snap(p: { x: number; y: number }) {
  return { x: Math.round(p.x / GRID) * GRID, y: Math.round(p.y / GRID) * GRID };
}
