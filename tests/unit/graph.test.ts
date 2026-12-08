import { describe, expect, it } from 'vitest';
import { defaultNodeConfig, isRegisteredNodeType } from '@studio/node-registry';
import {
  buildGraph,
  buildNodeInput,
  createPlan,
  nextActions,
  topologicalSort,
  validateWorkflow,
  type NodeStates,
} from '@studio/workflow-engine';
import type { WorkflowDefinition } from '@studio/shared';

type N = { id: string; type: string; config?: Record<string, unknown>; disabled?: boolean; credentialId?: string | null };

function wf(nodes: N[], edges: [string, string, string?][]): WorkflowDefinition {
  return {
    nodes: nodes.map((n, i) => ({
      id: n.id,
      type: n.type,
      position: { x: i * 100, y: 0 },
      data: {
        config: { ...(isRegisteredNodeType(n.type) ? defaultNodeConfig(n.type) : {}), ...(n.config ?? {}) },
        credentialId: n.credentialId ?? null,
        ...(n.disabled ? { disabled: true } : {}),
      },
    })),
    edges: edges.map(([s, t, h], i) => ({ id: `e${i}`, source: s, target: t, sourceHandle: h ?? null, targetHandle: null })),
    settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
  };
}

const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);

describe('validateWorkflow', () => {
  it('accepts a simple manual â†’ prompt â†’ gemini chain', () => {
    const r = validateWorkflow(
      wf(
        [
          { id: 'm', type: 'trigger.manual' },
          { id: 'p', type: 'input.prompt' },
          { id: 'g', type: 'ai.gemini' },
        ],
        [
          ['m', 'p'],
          ['p', 'g'],
        ],
      ),
      { demoMode: true },
    );
    expect(r.valid).toBe(true);
    expect(r.order).toEqual(['m', 'p', 'g']);
    expect(r.triggerNodeId).toBe('m');
  });

  it('rejects cycles', () => {
    const r = validateWorkflow(
      wf(
        [
          { id: 'm', type: 'trigger.manual' },
          { id: 'a', type: 'util.set' },
          { id: 'b', type: 'util.set' },
        ],
        [
          ['m', 'a'],
          ['a', 'b'],
          ['b', 'a'],
        ],
      ),
      { demoMode: true },
    );
    expect(r.valid).toBe(false);
    expect(codes(r)).toContain('CYCLE');
  });

  it('requires a trigger and flags unreachable nodes', () => {
    const r = validateWorkflow(wf([{ id: 'p', type: 'input.prompt' }], []), { demoMode: true });
    expect(codes(r)).toContain('NO_TRIGGER');
    expect(codes(r)).toContain('UNREACHABLE');
  });

  it('rejects unknown node types, self loops and incoming edges into triggers', () => {
    const r = validateWorkflow(
      wf(
        [
          { id: 'm', type: 'trigger.manual' },
          { id: 'x', type: 'nope.unknown' },
          { id: 's', type: 'util.set' },
        ],
        [
          ['s', 's'],
          ['s', 'm'],
          ['m', 's'],
        ],
      ),
      { demoMode: true },
    );
    expect(codes(r)).toEqual(expect.arrayContaining(['UNKNOWN_NODE_TYPE', 'SELF_LOOP', 'TRIGGER_INPUT']));
  });

  it('reports missing upstream data dependencies', () => {
    const r = validateWorkflow(
      wf(
        [
          { id: 'm', type: 'trigger.manual' },
          { id: 'g', type: 'ai.gemini' },
        ],
        [['m', 'g']],
      ),
      { demoMode: true },
    );
    expect(r.valid).toBe(false);
    expect(r.issues.find((i) => i.code === 'MISSING_INPUT')?.nodeId).toBe('g');
  });

  it('requires credentials outside demo mode but not in demo mode', () => {
    const def = wf(
      [
        { id: 'm', type: 'trigger.manual' },
        { id: 'p', type: 'input.prompt' },
        { id: 'g', type: 'ai.gemini' },
      ],
      [
        ['m', 'p'],
        ['p', 'g'],
      ],
    );
    expect(validateWorkflow(def, { demoMode: true }).valid).toBe(true);
    const real = validateWorkflow(def, { demoMode: false });
    expect(codes(real)).toContain('CREDENTIAL_REQUIRED');
  });

  it('rejects a credential of the wrong provider type', () => {
    const def = wf(
      [
        { id: 'm', type: 'trigger.manual' },
        { id: 'p', type: 'input.prompt' },
        { id: 'g', type: 'ai.gemini', credentialId: 'c1' },
      ],
      [
        ['m', 'p'],
        ['p', 'g'],
      ],
    );
    const r = validateWorkflow(def, { demoMode: false, credentials: new Map([['c1', 'pexels']]) });
    expect(codes(r)).toContain('CREDENTIAL_TYPE');
  });

  it('only allows one schedule trigger', () => {
    const r = validateWorkflow(
      wf(
        [
          { id: 's1', type: 'trigger.schedule' },
          { id: 's2', type: 'trigger.schedule' },
        ],
        [],
      ),
      { demoMode: true },
    );
    expect(codes(r)).toContain('SINGLETON');
  });

  it('rejects malformed input with schema issues instead of throwing', () => {
    const r = validateWorkflow({ nodes: 'nope' }, { demoMode: true });
    expect(r.valid).toBe(false);
    expect(codes(r)).toContain('SCHEMA');
  });
});

describe('topological ordering', () => {
  it('orders a diamond stably in definition order', () => {
    const g = buildGraph(
      wf(
        [
          { id: 'm', type: 'trigger.manual' },
          { id: 'a', type: 'util.set' },
          { id: 'b', type: 'util.set' },
          { id: 'c', type: 'util.set' },
        ],
        [
          ['m', 'a'],
          ['m', 'b'],
          ['a', 'c'],
          ['b', 'c'],
        ],
      ),
    );
    expect(topologicalSort(g).order).toEqual(['m', 'a', 'b', 'c']);
  });
});

describe('planner', () => {
  const diamond = wf(
    [
      { id: 'm', type: 'trigger.manual' },
      { id: 'a', type: 'util.set' },
      { id: 'b', type: 'util.set' },
      { id: 'c', type: 'util.set' },
    ],
    [
      ['m', 'a'],
      ['m', 'b'],
      ['a', 'c'],
      ['b', 'c'],
    ],
  );

  it('runs the trigger first, then nodes whose inputs are complete', () => {
    const plan = createPlan(diamond, 'm');
    expect(nextActions(plan, {}).run).toEqual(['m']);
    const s: NodeStates = { m: { status: 'SUCCESS', output: {} } };
    expect(nextActions(plan, s).run).toEqual(['a', 'b']);
    s.a = { status: 'SUCCESS', output: { x: 1 } };
    s.b = { status: 'RUNNING' };
    expect(nextActions(plan, s).run).toEqual([]); // c waits for b
    s.b = { status: 'SUCCESS', output: { y: 2 } };
    expect(nextActions(plan, s).run).toEqual(['c']);
    s.c = { status: 'SUCCESS', output: {} };
    expect(nextActions(plan, s).complete).toBe(true);
  });

  it('merges upstream outputs into the node input', () => {
    const plan = createPlan(diamond, 'm');
    const s: NodeStates = {
      m: { status: 'SUCCESS', output: { trigger: 't' } },
      a: { status: 'SUCCESS', output: { x: 1, shared: 'a' } },
      b: { status: 'SUCCESS', output: { y: 2, shared: 'b', __internal: true } },
    };
    expect(buildNodeInput(plan, 'c', s)).toEqual({ trigger: 't', x: 1, y: 2, shared: 'b' });
  });

  it('skips the inactive branch of a condition', () => {
    const def = wf(
      [
        { id: 'm', type: 'trigger.manual' },
        { id: 'if', type: 'logic.condition' },
        { id: 't', type: 'util.set' },
        { id: 'f', type: 'util.set' },
      ],
      [
        ['m', 'if'],
        ['if', 't', 'true'],
        ['if', 'f', 'false'],
      ],
    );
    const plan = createPlan(def, 'm');
    const next = nextActions(plan, { m: { status: 'SUCCESS', output: {} }, if: { status: 'SUCCESS', output: { branch: 'true' } } });
    expect(next.run).toEqual(['t']);
    expect(next.skip).toEqual(['f']);
  });

  it('passes data through disabled nodes', () => {
    const def = wf(
      [
        { id: 'm', type: 'trigger.manual' },
        { id: 'a', type: 'util.set', disabled: true },
        { id: 'b', type: 'util.set' },
      ],
      [
        ['m', 'a'],
        ['a', 'b'],
      ],
    );
    const plan = createPlan(def, 'm');
    const next = nextActions(plan, { m: { status: 'SUCCESS', output: {} } });
    expect(next.passthrough).toEqual(['a']);
    expect(next.run).toEqual(['b']);
  });

  it('stops scheduling after a failure', () => {
    const plan = createPlan(diamond, 'm');
    const next = nextActions(plan, { m: { status: 'SUCCESS', output: {} }, a: { status: 'FAILED' } });
    expect(next.failed).toBe(true);
    expect(next.run).toEqual([]);
  });

  it('is idempotent for identical state', () => {
    const plan = createPlan(diamond, 'm');
    const s: NodeStates = { m: { status: 'SUCCESS', output: {} } };
    expect(nextActions(plan, s)).toEqual(nextActions(plan, s));
  });
});
