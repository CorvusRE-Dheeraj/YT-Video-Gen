import { describe, expect, it } from 'vitest';
import { lastLocalDates, safeTimeZone } from '../../apps/api/src/services/analytics';
import { edgeState } from '../../apps/web/src/editor/edge-state';
import { bestRowLength, findFreePosition, hasOverlaps, layoutGraph, NODE_HEIGHT, NODE_WIDTH } from '../../apps/web/src/editor/layout';

const chain = (n: number) => {
  const nodes = Array.from({ length: n }, (_, i) => ({ id: `n${i}` }));
  const edges = nodes.slice(1).map((node, i) => ({ source: `n${i}`, target: node.id }));
  return { nodes, edges };
};

const boxes = (pos: Record<string, { x: number; y: number }>) => Object.entries(pos).map(([id, position]) => ({ id, position }));

describe('builder layout', () => {
  it('lays a short chain out left to right on one row without overlaps', () => {
    const { nodes, edges } = chain(4);
    const pos = layoutGraph(nodes, edges);
    const xs = nodes.map((n) => pos[n.id]!.x);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);
    expect(new Set(nodes.map((n) => pos[n.id]!.y)).size).toBe(1);
    expect(hasOverlaps(boxes(pos))).toBe(false);
  });

  it('wraps a long chain into rows that fit the viewport, keeping execution order', () => {
    const { nodes, edges } = chain(12);
    const pos = layoutGraph(nodes, edges, { viewport: { width: 1000, height: 600 } });
    const rows = [...new Set(nodes.map((n) => pos[n.id]!.y))].sort((a, b) => a - b);
    expect(rows.length).toBeGreaterThan(1);
    // Every row reads left to right and the next row starts below the previous one.
    for (let i = 1; i < nodes.length; i++) {
      const a = pos[nodes[i - 1]!.id]!;
      const b = pos[nodes[i]!.id]!;
      expect(b.x > a.x || b.y > a.y).toBe(true);
    }
    expect(hasOverlaps(boxes(pos))).toBe(false);
    // Positions are snapped to the 20px canvas grid.
    for (const p of Object.values(pos)) expect([p.x % 20, p.y % 20]).toEqual([0, 0]);
  });

  it('keeps branches of a condition on separate lanes', () => {
    const nodes = [{ id: 'start' }, { id: 'check' }, { id: 'yes' }, { id: 'no' }];
    const edges = [
      { source: 'start', target: 'check' },
      { source: 'check', target: 'yes' },
      { source: 'check', target: 'no' },
    ];
    const pos = layoutGraph(nodes, edges);
    expect(pos.yes!.x).toBe(pos.no!.x);
    expect(pos.yes!.y).not.toBe(pos.no!.y);
    expect(hasOverlaps(boxes(pos))).toBe(false);
  });

  it('picks the row length that gives the largest zoom', () => {
    // A wide, short viewport prefers long rows; a narrow, tall one prefers short rows.
    expect(bestRowLength(12, NODE_WIDTH, 108, { width: 4000, height: 300 })).toBe(12);
    expect(bestRowLength(12, NODE_WIDTH, 108, { width: 700, height: 2000 })).toBeLessThanOrEqual(3);
    expect(bestRowLength(1, NODE_WIDTH, 108, { width: 500, height: 500 })).toBe(1);
  });

  it('finds a free spot for a new node instead of covering an existing one', () => {
    const existing = [{ id: 'a', position: { x: 0, y: 0 } }];
    const p = findFreePosition(existing, { x: 10, y: 10 });
    expect(hasOverlaps([...existing, { id: 'new', position: p }])).toBe(false);
    expect(findFreePosition(existing, { x: 1000, y: 1000 })).toEqual({ x: 1000, y: 1000 });
    expect(hasOverlaps([existing[0]!, { id: 'b', position: { x: NODE_WIDTH - 10, y: NODE_HEIGHT - 10 } }])).toBe(true);
  });
});

describe('edge run state', () => {
  it('animates the edge into a running node and colours finished paths', () => {
    expect(edgeState('SUCCESS', 'RUNNING')).toBe('active');
    expect(edgeState('SUCCESS', 'SUCCESS')).toBe('done');
    expect(edgeState('SUCCESS', 'WAITING')).toBe('done');
    expect(edgeState('SUCCESS', 'FAILED')).toBe('failed');
    expect(edgeState('SUCCESS', 'SKIPPED')).toBe('skipped');
    expect(edgeState('SKIPPED', 'SKIPPED')).toBe('skipped');
    expect(edgeState(undefined, undefined)).toBe('idle');
    expect(edgeState('RUNNING', 'PENDING')).toBe('idle');
  });
});

describe('dashboard day buckets', () => {
  it('accepts IANA zones and falls back to UTC for anything else', () => {
    expect(safeTimeZone('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(safeTimeZone('America/Argentina/Buenos_Aires')).toBe('America/Argentina/Buenos_Aires');
    expect(safeTimeZone('Not/AZone')).toBe('UTC');
    expect(safeTimeZone("UTC'; DROP TABLE x;--")).toBe('UTC');
    expect(safeTimeZone(undefined)).toBe('UTC');
    expect(safeTimeZone(['Asia/Kolkata'])).toBe('UTC');
  });

  it('lists the last N local calendar dates, oldest first', () => {
    // 2026-12-07 18:44 UTC is already 8 December in India (00:14 IST).
    const at = new Date('2026-12-07T18:44:00Z');
    expect(lastLocalDates(3, 'UTC', at)).toEqual(['2026-12-05', '2026-12-06', '2026-12-07']);
    expect(lastLocalDates(3, 'Asia/Kolkata', at)).toEqual(['2026-12-06', '2026-12-07', '2026-12-08']);
    // Month and year boundaries.
    expect(lastLocalDates(2, 'UTC', new Date('2027-01-01T05:00:00Z'))).toEqual(['2026-12-31', '2027-01-01']);
  });
});
