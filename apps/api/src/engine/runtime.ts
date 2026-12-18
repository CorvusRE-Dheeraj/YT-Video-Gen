import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Execution, NodeExecution, Prisma, TriggerType, WorkflowVersion } from '@prisma/client';
import { getNodeDefinition, parseNodeConfig, retryPolicyFor } from '@studio/node-registry';
import {
  type ExecutionStatus,
  type LogLevel,
  type NodeStatus,
  type NodeStatusDetail,
  StudioError,
  TERMINAL_EXECUTION_STATUSES,
  type WorkflowDefinition,
  type WorkflowSettings,
  redactString,
  resolveDeep,
  toStudioError,
  workflowSettingsSchema,
} from '@studio/shared';
import {
  type ExecutionPlan,
  type NodeStates,
  buildGraph,
  buildNodeInput,
  createPlan,
  decideRetry,
  nextActions,
  selectTrigger,
  validateWorkflow,
} from '@studio/workflow-engine';
import type { AppContext } from '../context.js';
import { logger } from '../lib/logger.js';
import { isUniqueViolation, json } from '../lib/prisma.js';
import { InlineDispatcher } from '../queues/dispatcher.js';
import { decryptCredential } from '../services/credentials.js';
import { validationOptions } from '../services/media-library.js';
import { notify } from '../services/notifications.js';
import { getBudget, getMode, getPricing } from '../services/system-config.js';
import { assertWithinBudget, recordUsage, videosGeneratedToday } from '../services/usage.js';
import { ensureVersion } from '../services/workflow-versions.js';
import type { NodeContext, NodeHandler } from './types.js';

const TERMINAL = new Set<ExecutionStatus>(TERMINAL_EXECUTION_STATUSES);
const NODE_DONE = new Set<NodeStatus>(['SUCCESS', 'SKIPPED', 'FAILED', 'CANCELLED']);
const APPROVAL_LOCK_MS = 7 * 24 * 3600_000;
/** How often a worker running a node refreshes the node row (proof that it is alive) and checks for cancellation. */
export const NODE_HEARTBEAT_MS = 20_000;
/** A RUNNING node whose row has not been refreshed for this long has lost its worker (crash, restart, DB outage). */
export const STALE_NODE_MS = 2 * 60_000;
const CANCEL_POLL_MS = 3_000;
/** Recovery re-dispatches a delayed retry this long after its retryAt (the in-process timer normally fires first). */
const RETRY_GRACE_MS = 30_000;
/** A job that arrives more than this before the node's retryAt is early (e.g. a duplicate) and is ignored. */
const RETRY_EARLY_TOLERANCE_MS = 1_000;

export interface CreateExecutionParams {
  workflowId: string;
  triggerType: TriggerType;
  idempotencyKey: string;
  versionId?: string;
  triggerNodeId?: string;
  input?: Record<string, unknown>;
  scheduledAt?: Date;
  userId?: string | null;
  retryOfId?: string;
  checkpoints?: { nodeId: string; nodeType: string; output: Prisma.InputJsonValue; reusedFromId: string }[];
}

export interface CreateExecutionResult {
  execution: Execution;
  created: boolean;
}

function definitionOf(v: WorkflowVersion): WorkflowDefinition {
  return {
    nodes: v.nodes as WorkflowDefinition['nodes'],
    edges: v.edges as WorkflowDefinition['edges'],
    settings: workflowSettingsSchema.parse(v.settings ?? {}),
  };
}

/** Deep-map strings through the secret redactor (provider messages may echo keys). */
function scrub<T>(value: T): T {
  if (typeof value === 'string') return redactString(value) as T;
  if (Array.isArray(value)) return value.map(scrub) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)])) as T;
  }
  return value;
}

export class ExecutionRuntime {
  /** Nodes running in this process, keyed `executionId:nodeId`, so a cancel can abort them immediately. */
  private readonly running = new Map<string, AbortController>();

  constructor(
    private readonly app: AppContext,
    private readonly handlers: Record<string, NodeHandler>,
  ) {}

  /** True when a node of this execution is running in this process. */
  ownsRunningNode(executionId: string, nodeId: string): boolean {
    return this.running.has(`${executionId}:${nodeId}`);
  }

  /** A RUNNING node that no live worker is refreshing (its worker crashed, restarted or lost the database). */
  private isOrphaned(executionId: string, n: Pick<NodeExecution, 'nodeId' | 'status' | 'updatedAt'>, staleMs = STALE_NODE_MS): boolean {
    return n.status === 'RUNNING' && !this.ownsRunningNode(executionId, n.nodeId) && Date.now() - n.updatedAt.getTime() > staleMs;
  }

  // -------------------------------------------------------------------------
  // Creation
  // -------------------------------------------------------------------------

  async createExecution(p: CreateExecutionParams): Promise<CreateExecutionResult> {
    const { prisma } = this.app;
    const existing = await prisma.execution.findUnique({ where: { idempotencyKey: p.idempotencyKey } });
    if (existing) return { execution: existing, created: false };

    const workflow = await prisma.workflow.findUnique({ where: { id: p.workflowId } });
    if (!workflow) throw new StudioError('not_found', 'Workflow not found');
    const version = p.versionId
      ? await prisma.workflowVersion.findUniqueOrThrow({ where: { id: p.versionId } })
      : await ensureVersion(prisma, workflow);
    const def = definitionOf(version);
    const mode = await getMode(this.app);

    const recordTerminal = async (status: 'FAILED' | 'SKIPPED', message: string, triggerNodeId = '') => {
      try {
        const execution = await prisma.execution.create({
          data: {
            workflowId: workflow.id,
            workflowVersionId: version.id,
            status,
            triggerType: p.triggerType,
            triggerNodeId,
            idempotencyKey: p.idempotencyKey,
            errorMessage: message,
            completedAt: new Date(),
            isDemo: mode.demoMode,
            createdById: p.userId ?? null,
            ...(p.scheduledAt ? { scheduledAt: p.scheduledAt } : {}),
          },
        });
        await this.publishStatus(execution);
        return { execution, created: true };
      } catch (err) {
        if (isUniqueViolation(err)) {
          return { execution: await prisma.execution.findUniqueOrThrow({ where: { idempotencyKey: p.idempotencyKey } }), created: false };
        }
        throw err;
      }
    };

    // Same checks as the editor's Validate button, including the Local Stock Media Library contents.
    const validation = validateWorkflow(def, await validationOptions(this.app, workflow.ownerId, mode.demoMode));
    const trigger = selectTrigger(buildGraph(def), p.triggerType, p.triggerNodeId);
    if (!validation.valid || !trigger) {
      const msg = !trigger
        ? 'No enabled trigger node matches this run'
        : `Workflow is invalid: ${validation.issues
            .filter((i) => i.severity === 'error')
            .map((i) => i.message)
            .slice(0, 3)
            .join('; ')}`;
      if (p.triggerType === 'MANUAL' || p.triggerType === 'RETRY') {
        throw new StudioError('validation', msg, { details: validation.issues });
      }
      return recordTerminal('FAILED', msg);
    }

    if (!mode.demoMode) {
      const budget = await getBudget(this.app);
      if (budget.maxVideosPerDay !== null && (await videosGeneratedToday(this.app)) >= budget.maxVideosPerDay) {
        const msg = `Daily video limit reached (${budget.maxVideosPerDay}); run skipped`;
        if (p.triggerType === 'MANUAL') throw new StudioError('budget', msg);
        return recordTerminal('SKIPPED', msg, trigger.id);
      }
    }

    const active = await this.activeLock(workflow.id);
    if (active) {
      const msg = `Previous execution ${active} is still running`;
      if (p.triggerType === 'SCHEDULE' && def.settings.overlapPolicy === 'skip') {
        return recordTerminal('SKIPPED', `Skipped overlapping scheduled run: ${msg}`, trigger.id);
      }
      if (p.triggerType !== 'SCHEDULE')
        throw new StudioError('conflict', `Workflow is already running (${active}). Wait for it to finish or cancel it.`);
      // overlapPolicy === 'queue': fall through; startExecution waits for the lock.
    }

    let execution: Execution;
    try {
      execution = await prisma.$transaction(async (tx) => {
        const e = await tx.execution.create({
          data: {
            workflowId: workflow.id,
            workflowVersionId: version.id,
            status: 'QUEUED',
            triggerType: p.triggerType,
            triggerNodeId: trigger.id,
            idempotencyKey: p.idempotencyKey,
            input: json(p.input ?? {}),
            isDemo: mode.demoMode,
            createdById: p.userId ?? null,
            ...(p.scheduledAt ? { scheduledAt: p.scheduledAt } : {}),
            ...(p.retryOfId ? { retryOfId: p.retryOfId } : {}),
          },
        });
        if (p.checkpoints?.length) {
          await tx.nodeExecution.createMany({
            data: p.checkpoints.map((c) => ({
              executionId: e.id,
              nodeId: c.nodeId,
              nodeType: c.nodeType,
              status: 'SUCCESS' as const,
              output: c.output,
              attempt: 0,
              reusedFromId: c.reusedFromId,
              startedAt: new Date(),
              completedAt: new Date(),
              durationMs: 0,
            })),
          });
        }
        return e;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return { execution: await prisma.execution.findUniqueOrThrow({ where: { idempotencyKey: p.idempotencyKey } }), created: false };
      }
      throw err;
    }
    await this.log(
      execution.id,
      null,
      'info',
      `Execution queued (${p.triggerType.toLowerCase()} trigger, workflow v${version.version}${mode.demoMode ? ', DEMO MODE' : ''})`,
    );
    if (p.checkpoints?.length) {
      await this.log(execution.id, null, 'info', `Reusing ${p.checkpoints.length} checkpoint(s) from execution ${p.retryOfId}`);
    }
    await this.publishStatus(execution);
    await this.app.dispatcher.enqueue('workflow', { kind: 'start', executionId: execution.id });
    return { execution, created: true };
  }

  /** Returns the id of the execution holding a live lock for the workflow, if any. */
  private async activeLock(workflowId: string): Promise<string | null> {
    const lock = await this.app.prisma.executionLock.findUnique({ where: { workflowId } });
    if (!lock) return null;
    if (lock.expiresAt < new Date()) return null;
    const holder = await this.app.prisma.execution.findUnique({ where: { id: lock.executionId }, select: { status: true } });
    if (!holder || TERMINAL.has(holder.status)) return null;
    return lock.executionId;
  }

  private async acquireLock(execution: Execution, settings: WorkflowSettings): Promise<boolean> {
    const { prisma } = this.app;
    const expiresAt = new Date(Date.now() + settings.executionTimeoutMinutes * 60_000);
    const lock = await prisma.executionLock.findUnique({ where: { workflowId: execution.workflowId } });
    if (lock?.executionId === execution.id) return true;
    if (lock) {
      const holder = await this.activeLock(execution.workflowId);
      if (holder) return false;
      // Stale lock (expired or holder finished): remove it, guarded by executionId so we never delete a fresh one.
      await prisma.executionLock.deleteMany({ where: { workflowId: execution.workflowId, executionId: lock.executionId } });
    }
    try {
      await prisma.executionLock.create({ data: { workflowId: execution.workflowId, executionId: execution.id, expiresAt } });
      return true;
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }

  private async extendLock(execution: Pick<Execution, 'id' | 'workflowId'>, ms: number): Promise<void> {
    await this.app.prisma.executionLock.updateMany({
      where: { workflowId: execution.workflowId, executionId: execution.id },
      data: { expiresAt: new Date(Date.now() + ms) },
    });
  }

  // -------------------------------------------------------------------------
  // Start / advance
  // -------------------------------------------------------------------------

  async startExecution(executionId: string): Promise<void> {
    const { prisma } = this.app;
    const execution = await prisma.execution.findUnique({ where: { id: executionId }, include: { workflowVersion: true } });
    if (!execution) return;
    if (execution.status !== 'QUEUED') {
      if (!TERMINAL.has(execution.status)) await this.advance(executionId);
      return;
    }
    if (execution.cancelRequested) return this.finalize(executionId, 'CANCELLED', { errorMessage: 'Cancelled before start' });
    const def = definitionOf(execution.workflowVersion);
    const acquired = await this.acquireLock(execution, def.settings);
    if (!acquired) {
      if (execution.triggerType === 'SCHEDULE' && def.settings.overlapPolicy === 'queue') {
        await this.log(executionId, null, 'info', 'Waiting for the previous execution to finish (overlap policy: queue)');
        await this.app.dispatcher.enqueue(
          'workflow',
          { kind: 'start', executionId },
          { delayMs: 60_000, jobId: `start-${executionId}-${Date.now()}` },
        );
        return;
      }
      return this.finalize(executionId, 'SKIPPED', { errorMessage: 'Another execution of this workflow is running' });
    }
    const updated = await prisma.execution.update({ where: { id: executionId }, data: { status: 'RUNNING', startedAt: new Date() } });
    await this.log(executionId, null, 'info', 'Execution started');
    await this.publishStatus(updated);
    await this.advance(executionId);
  }

  private async loadState(executionId: string) {
    const execution = await this.app.prisma.execution.findUnique({
      where: { id: executionId },
      include: { workflowVersion: true, nodes: true, workflow: { select: { ownerId: true } } },
    });
    if (!execution) return null;
    const def = definitionOf(execution.workflowVersion);
    const plan = createPlan(def, execution.triggerNodeId);
    const states: NodeStates = {};
    for (const n of execution.nodes) states[n.nodeId] = { status: n.status, output: (n.output as Record<string, unknown>) ?? null };
    return { execution, def, plan, states };
  }

  /** Decide and dispatch the next step. Safe to call concurrently and repeatedly. */
  async advance(executionId: string): Promise<void> {
    const { prisma } = this.app;
    const st = await this.loadState(executionId);
    if (!st) return;
    const { execution, plan, states } = st;
    if (TERMINAL.has(execution.status) || execution.status === 'QUEUED') return;
    if (execution.cancelRequested) {
      const running = execution.nodes.some((n) => n.status === 'RUNNING');
      if (!running) await this.finalize(executionId, 'CANCELLED', { errorMessage: 'Cancelled by user' });
      return;
    }
    const actions = nextActions(plan, states);

    for (const id of [...actions.skip, ...actions.passthrough]) {
      const node = plan.graph.nodes.get(id)!;
      const passthrough = actions.passthrough.includes(id);
      await prisma.nodeExecution.upsert({
        where: { executionId_nodeId: { executionId, nodeId: id } },
        create: {
          executionId,
          nodeId: id,
          nodeType: node.type,
          status: 'SKIPPED',
          output: passthrough ? json({ __passthrough: true }) : json(null),
          completedAt: new Date(),
        },
        update: {},
      });
      await this.publishNode(execution, id, node.type, 'SKIPPED');
      await this.log(executionId, id, 'info', passthrough ? 'Node disabled — passing data through' : 'Node skipped (inactive branch)');
    }

    if (actions.failed) {
      const stillRunning = execution.nodes.some((n) => n.status === 'RUNNING' || n.status === 'PENDING');
      if (!stillRunning) {
        const failed = execution.nodes.find((n) => n.status === 'FAILED');
        await this.finalize(executionId, 'FAILED', {
          errorMessage: failed?.errorMessage ?? 'A node failed',
          failedNodeId: failed?.nodeId ?? null,
        });
      }
      return;
    }
    if (actions.complete) {
      await this.finalize(executionId, 'SUCCESS');
      return;
    }

    if (actions.run.length) {
      await prisma.nodeExecution.createMany({
        data: actions.run.map((id) => ({ executionId, nodeId: id, nodeType: plan.graph.nodes.get(id)!.type, status: 'PENDING' as const })),
        skipDuplicates: true,
      });
      const rows = await prisma.nodeExecution.findMany({ where: { executionId, nodeId: { in: actions.run } } });
      for (const row of rows) {
        if (row.status !== 'PENDING') continue;
        const def = getNodeDefinition(row.nodeType);
        if (!def) continue;
        await this.publishNode(execution, row.nodeId, row.nodeType, 'PENDING');
        await this.app.dispatcher.enqueue(def.queue, { kind: 'node', executionId, nodeId: row.nodeId, attempt: row.attempt + 1 });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Node execution
  // -------------------------------------------------------------------------

  async processNode(executionId: string, nodeId: string, attempt: number): Promise<void> {
    const { prisma } = this.app;
    const st = await this.loadState(executionId);
    if (!st) return;
    const { execution, def, plan, states } = st;
    if (TERMINAL.has(execution.status)) return;
    if (execution.cancelRequested) return this.advance(executionId);

    const node = plan.graph.nodes.get(nodeId);
    const nodeDef = node ? getNodeDefinition(node.type) : undefined;
    const row = execution.nodes.find((n) => n.nodeId === nodeId);
    if (!node || !nodeDef || !row) return;
    if (NODE_DONE.has(row.status)) return this.advance(executionId);
    if (row.status === 'WAITING') return;
    if (row.attempt >= attempt) return; // duplicate / stale job
    // A delayed retry is not run early (duplicate job or recovery race); its own timer or recovery brings it back.
    if (row.status === 'PENDING' && row.retryAt && row.retryAt.getTime() > Date.now() + RETRY_EARLY_TOLERANCE_MS) return;

    const claimed = await prisma.nodeExecution.updateMany({
      where: { id: row.id, status: { in: ['PENDING', 'RUNNING'] }, attempt: { lt: attempt } },
      data: {
        status: 'RUNNING',
        attempt,
        startedAt: new Date(),
        errorMessage: null,
        errorKind: null,
        progress: 0,
        retryAt: null,
        statusDetail: null,
      },
    });
    if (claimed.count === 0) return;
    if (execution.status === 'WAITING_FOR_PROVIDER') {
      // The delayed retry is starting: the execution is running again.
      const resumed = await prisma.execution.updateMany({
        where: { id: executionId, status: 'WAITING_FOR_PROVIDER' },
        data: { status: 'RUNNING' },
      });
      if (resumed.count) {
        const u = await prisma.execution.findUnique({ where: { id: executionId } });
        if (u) await this.publishStatus(u);
      }
    }
    const detail: { value: NodeStatusDetail | null } = { value: null };
    const controller = new AbortController();
    const runKey = `${executionId}:${nodeId}`;
    this.running.set(runKey, controller);

    const input = buildNodeInput(plan, nodeId, states);
    const triggerRow = execution.nodes.find((n) => n.nodeId === execution.triggerNodeId);
    const started = Date.now();
    const workDir = path.join(this.app.workDir, executionId, `${nodeId}-${attempt}`);
    let timeout: NodeJS.Timeout | undefined;
    let cancelPoll: NodeJS.Timeout | undefined;

    try {
      await this.publishNode(execution, nodeId, node.type, 'RUNNING');
      await this.extendLock(execution, def.settings.executionTimeoutMinutes * 60_000);
      const parsed = parseNodeConfig(node.type, node.data.config);
      if (!parsed.success) throw new StudioError('validation', `Invalid configuration: ${parsed.issues[0]?.message ?? 'invalid'}`);
      const templatedKeys = nodeDef.fields.filter((f) => f.templated).map((f) => f.key);
      const templateContext = { ...input, trigger: (triggerRow?.output as Record<string, unknown> | null)?.trigger ?? {} };
      const config: Record<string, unknown> = { ...parsed.data };
      const missing: string[] = [];
      for (const k of templatedKeys) config[k] = resolveDeep(config[k], templateContext, missing);
      if (missing.length) {
        await this.log(executionId, nodeId, 'warn', `Unresolved template variables: ${missing.join(', ')}`);
      }
      await prisma.nodeExecution.update({ where: { id: row.id }, data: { input: json(scrub(summariseInput(input))) } });

      await mkdir(workDir, { recursive: true });
      const [mode, pricing, budget] = await Promise.all([getMode(this.app), getPricing(this.app), getBudget(this.app)]);
      const ctx = this.buildContext({
        execution,
        ownerId: execution.workflow.ownerId,
        nodeExecution: row,
        nodeId,
        nodeType: node.type,
        definition: nodeDef,
        attempt,
        config,
        input,
        settings: def.settings,
        credentialId: node.data.credentialId ?? null,
        isDemo: execution.isDemo,
        demoFailureRate: mode.demoMode ? mode.demoFailureRate : 0,
        pricing,
        budget,
        signal: controller.signal,
        workDir,
        detail,
      });

      timeout = setTimeout(
        () =>
          controller.abort(new StudioError('timeout', `${nodeDef.displayName} timed out after ${Math.round(nodeDef.timeoutMs / 1000)}s`)),
        nodeDef.timeoutMs,
      );
      // Cancellation check (another process may have requested it) and heartbeat (proves this worker is alive).
      let lastBeat = Date.now();
      cancelPoll = setInterval(() => {
        void prisma.execution
          .findUnique({ where: { id: executionId }, select: { cancelRequested: true } })
          .then((e) => {
            if (e?.cancelRequested) controller.abort(new StudioError('cancelled', 'Cancelled by user'));
          })
          .catch(() => undefined);
        if (Date.now() - lastBeat >= NODE_HEARTBEAT_MS) {
          lastBeat = Date.now();
          void prisma.nodeExecution
            .updateMany({ where: { id: row.id, status: 'RUNNING', attempt }, data: { updatedAt: new Date() } })
            .catch(() => undefined);
        }
      }, CANCEL_POLL_MS);

      const handler = this.handlers[node.type];
      if (!handler) throw new StudioError('validation', `No handler registered for node type ${node.type}`);
      const result = await Promise.race([
        handler(ctx),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason ?? new StudioError('cancelled', 'Aborted')), {
            once: true,
          });
        }),
      ]);
      const durationMs = Date.now() - started;

      if (result.kind === 'wait_approval') {
        await prisma.nodeExecution.update({
          where: { id: row.id },
          data: { status: 'WAITING', output: json(scrub(result.output)), durationMs, progress: null },
        });
        const updated = await prisma.execution.update({ where: { id: executionId }, data: { status: 'WAITING_FOR_APPROVAL' } });
        await this.extendLock(execution, APPROVAL_LOCK_MS);
        await this.publishNode(execution, nodeId, node.type, 'WAITING', null, durationMs);
        await this.publishStatus(updated);
        await this.log(executionId, nodeId, 'info', 'Waiting for approval — no worker is held while waiting');
        return;
      }

      // "using_fallback" stays visible after success; transient details (waiting/retrying) are cleared.
      const finalDetail = detail.value === 'using_fallback' ? 'using_fallback' : null;
      await prisma.nodeExecution.update({
        where: { id: row.id },
        data: {
          status: 'SUCCESS',
          output: json(scrub(result.output)),
          completedAt: new Date(),
          durationMs,
          progress: 1,
          statusDetail: finalDetail,
        },
      });
      await this.publishNode(execution, nodeId, node.type, 'SUCCESS', null, durationMs, { detail: finalDetail });
      await this.log(executionId, nodeId, 'info', `${nodeDef.displayName} succeeded in ${(durationMs / 1000).toFixed(1)}s`);
      const current = await prisma.execution.findUnique({ where: { id: executionId }, select: { status: true } });
      if (current?.status === 'WAITING_FOR_PROVIDER') {
        const u = await prisma.execution.update({ where: { id: executionId }, data: { status: 'RUNNING' } });
        await this.publishStatus(u);
      }
      await this.advance(executionId);
    } catch (raw) {
      const err = toStudioError(controller.signal.aborted && controller.signal.reason ? controller.signal.reason : raw);
      const durationMs = Date.now() - started;
      const message = redactString(err.message);
      if (err.kind === 'cancelled') {
        await prisma.nodeExecution.update({
          where: { id: row.id },
          data: { status: 'CANCELLED', errorMessage: message, completedAt: new Date(), durationMs },
        });
        await this.publishNode(execution, nodeId, node.type, 'CANCELLED', message, durationMs);
        await this.finalize(executionId, 'CANCELLED', { errorMessage: 'Cancelled by user' });
        return;
      }
      const retryPolicy = retryPolicyFor(nodeDef, node.data.config);
      const decision = decideRetry(err, attempt, retryPolicy);
      // Never schedule a retry the execution's time limit would cut off: fail now with a clear reason.
      const limitMs = def.settings.executionTimeoutMinutes * 60_000;
      const startedAt = (execution.startedAt ?? execution.createdAt).getTime();
      const pastLimit = decision.retry && Date.now() + decision.delayMs + 60_000 > startedAt + limitMs;
      if (pastLimit) {
        await this.log(
          executionId,
          nodeId,
          'warn',
          `Not retrying: the next attempt (in ${formatDelay(decision.delayMs)}) would pass the ${def.settings.executionTimeoutMinutes} minute execution limit`,
        );
      }
      if (decision.retry && !pastLimit) {
        // Provider busy / rate limited: the execution waits for the provider. Other transient errors: plain retry.
        const waiting = err.kind === 'rate_limit';
        const nodeDetail: NodeStatusDetail = waiting ? 'waiting_for_provider' : 'retrying';
        const retryAt = new Date(Date.now() + decision.delayMs);
        // The delay is persisted, so a restart (or the recovery sweep) resumes at retryAt instead of retrying at once.
        await prisma.nodeExecution.update({
          where: { id: row.id },
          data: { status: 'PENDING', errorMessage: message, errorKind: err.kind, durationMs, retryAt, statusDetail: nodeDetail },
        });
        await this.log(
          executionId,
          nodeId,
          'warn',
          `${message} — ${waiting ? 'waiting for the provider; ' : ''}${decision.reason} in ${formatDelay(decision.delayMs)} (attempt ${attempt + 1} of ${retryPolicy.maxAttempts}; earlier results of this run are kept)`,
        );
        await this.publishNode(execution, nodeId, node.type, 'PENDING', message, durationMs, {
          detail: nodeDetail,
          retryAt: retryAt.toISOString(),
        });
        if (waiting) {
          const w = await prisma.execution.updateMany({
            where: { id: executionId, status: 'RUNNING' },
            data: { status: 'WAITING_FOR_PROVIDER' },
          });
          if (w.count) {
            const u = await prisma.execution.findUnique({ where: { id: executionId } });
            if (u) await this.publishStatus(u);
          }
        }
        await this.app.dispatcher.enqueue(
          nodeDef.queue,
          { kind: 'node', executionId, nodeId, attempt: attempt + 1 },
          { delayMs: decision.delayMs },
        );
        return;
      }
      await prisma.nodeExecution.update({
        where: { id: row.id },
        data: {
          status: 'FAILED',
          errorMessage: message,
          errorKind: err.kind,
          completedAt: new Date(),
          durationMs,
          retryAt: null,
          statusDetail: null,
        },
      });
      await this.log(executionId, nodeId, 'error', `${nodeDef.displayName} failed: ${message}`, { kind: err.kind, attempt });
      await this.publishNode(execution, nodeId, node.type, 'FAILED', message, durationMs);
      await this.finalize(executionId, 'FAILED', { errorMessage: `${nodeDef.displayName}: ${message}`, failedNodeId: nodeId });
    } finally {
      if (timeout) clearTimeout(timeout);
      if (cancelPoll) clearInterval(cancelPoll);
      this.running.delete(runKey);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private buildContext(p: {
    execution: Execution;
    ownerId: string;
    nodeExecution: NodeExecution;
    nodeId: string;
    nodeType: string;
    definition: NodeContext['definition'];
    attempt: number;
    config: Record<string, unknown>;
    input: Record<string, unknown>;
    settings: WorkflowSettings;
    credentialId: string | null;
    isDemo: boolean;
    demoFailureRate: number;
    pricing: NodeContext['pricing'];
    budget: NodeContext['budget'];
    signal: AbortSignal;
    workDir: string;
    detail: { value: NodeStatusDetail | null };
  }): NodeContext {
    const app = this.app;
    const writeLog = this.log.bind(this);
    const publishStatus = this.publishStatus.bind(this);
    const publishNode = this.publishNode.bind(this);
    let lastProgress = 0;
    return {
      app,
      executionId: p.execution.id,
      workflowId: p.execution.workflowId,
      ownerId: p.ownerId,
      nodeId: p.nodeId,
      nodeType: p.nodeType,
      definition: p.definition,
      attempt: p.attempt,
      isDemo: p.isDemo,
      demoFailureRate: p.demoFailureRate,
      config: p.config,
      input: p.input,
      settings: p.settings,
      trigger: { type: p.execution.triggerType, input: (p.execution.input as Record<string, unknown>) ?? {} },
      pricing: p.pricing,
      budget: p.budget,
      signal: p.signal,
      workDir: p.workDir,
      log: (level, message, metadata) => writeLog(p.execution.id, p.nodeId, level, message, metadata, p.nodeExecution.id),
      async progress(fraction, message) {
        const now = Date.now();
        if (now - lastProgress < 750 && fraction < 1) return;
        lastProgress = now;
        await app.prisma.nodeExecution.update({ where: { id: p.nodeExecution.id }, data: { progress: fraction } }).catch(() => undefined);
        await app.events.publish({
          type: 'node.progress',
          executionId: p.execution.id,
          workflowId: p.execution.workflowId,
          nodeId: p.nodeId,
          progress: fraction,
          ...(message ? { message } : {}),
          at: new Date().toISOString(),
        });
      },
      async setWaitingForProvider(waiting) {
        const updated = await app.prisma.execution.update({
          where: { id: p.execution.id },
          data: { status: waiting ? 'WAITING_FOR_PROVIDER' : 'RUNNING' },
        });
        await publishStatus(updated);
      },
      async setStatusDetail(next) {
        // "using_fallback" is sticky for this attempt: a later wait does not hide that substitute media is in use.
        const shown = p.detail.value === 'using_fallback' ? 'using_fallback' : next;
        if (shown !== p.detail.value) {
          p.detail.value = shown;
          await app.prisma.nodeExecution
            .updateMany({ where: { id: p.nodeExecution.id, status: 'RUNNING' }, data: { statusDetail: shown } })
            .catch(() => undefined);
          await publishNode(p.execution, p.nodeId, p.nodeType, 'RUNNING', null, null, { detail: shown });
        }
        // The execution status follows the wait (WAITING_FOR_PROVIDER while backing off, RUNNING otherwise).
        const waiting = next === 'waiting_for_provider';
        const from = waiting ? 'RUNNING' : 'WAITING_FOR_PROVIDER';
        const changed = await app.prisma.execution.updateMany({
          where: { id: p.execution.id, status: from },
          data: { status: waiting ? 'WAITING_FOR_PROVIDER' : 'RUNNING' },
        });
        if (changed.count) {
          const u = await app.prisma.execution.findUnique({ where: { id: p.execution.id } });
          if (u) await publishStatus(u);
        }
      },
      async credential<T>(providers: string[], required: boolean) {
        if (!p.credentialId) {
          if (required) throw new StudioError('auth', `${p.definition.displayName}: no credential selected`);
          return null;
        }
        const record = await app.prisma.credential.findFirst({ where: { id: p.credentialId, ownerId: p.ownerId } });
        if (!record) throw new StudioError('auth', `${p.definition.displayName}: selected credential was deleted`);
        if (!providers.includes(record.provider)) {
          if (required) throw new StudioError('validation', `${p.definition.displayName}: credential type ${record.provider} not accepted`);
          return null;
        }
        return { record, data: decryptCredential(app, record) as T };
      },
      async assertBudget(estimatedCost) {
        if (p.isDemo) return;
        await assertWithinBudget(app, p.execution.id, estimatedCost, p.settings.maxCostPerExecution);
      },
      async chargeUsage(u) {
        await recordUsage(app, {
          ...u,
          executionId: p.execution.id,
          nodeId: p.nodeId,
          isDemo: p.isDemo,
          estimatedCost: p.isDemo ? 0 : u.estimatedCost,
        });
      },
      throwIfCancelled() {
        if (p.signal.aborted) throw p.signal.reason instanceof Error ? p.signal.reason : new StudioError('cancelled', 'Cancelled');
      },
    };
  }

  // -------------------------------------------------------------------------
  // Finalisation, cancellation, retry, approvals
  // -------------------------------------------------------------------------

  async finalize(
    executionId: string,
    status: 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'SKIPPED',
    opts: { errorMessage?: string | null; failedNodeId?: string | null } = {},
  ): Promise<void> {
    const { prisma } = this.app;
    const now = new Date();
    const exec = await prisma.execution.findUnique({ where: { id: executionId } });
    if (!exec || TERMINAL.has(exec.status)) return;
    // One transaction: nobody (UI, scheduler overlap check) can observe a terminal execution whose
    // nodes are still RUNNING or whose workflow lock is still held.
    const changed = await prisma.$transaction(async (tx) => {
      const res = await tx.execution.updateMany({
        where: { id: executionId, status: { notIn: [...TERMINAL] } },
        data: {
          status,
          completedAt: now,
          duration: exec.startedAt ? now.getTime() - exec.startedAt.getTime() : null,
          errorMessage: opts.errorMessage ? redactString(opts.errorMessage).slice(0, 2000) : null,
          failedNodeId: opts.failedNodeId ?? null,
        },
      });
      if (res.count === 0) return false;
      if (status !== 'SUCCESS') {
        await tx.nodeExecution.updateMany({
          where: { executionId, status: { in: ['PENDING', 'RUNNING', 'WAITING'] } },
          data: { status: 'CANCELLED', completedAt: now, retryAt: null },
        });
        await tx.generatedVideo.updateMany({ where: { executionId, status: 'GENERATING' }, data: { status: 'FAILED' } });
        // An upload interrupted while sending bytes may or may not have reached YouTube. Keep the (encrypted)
        // resumable session so the next attempt asks YouTube first and never blindly uploads a second copy.
        await tx.youTubeUpload.updateMany({
          where: { executionId, uploadStatus: 'UPLOADING' },
          data: {
            uploadStatus: 'UNCERTAIN',
            errorMessage: `Upload interrupted (execution ${status.toLowerCase()}). A retry checks the saved YouTube session before sending anything.`,
          },
        });
        await tx.approvalRequest.updateMany({
          where: { executionId, status: 'PENDING' },
          data: { status: 'REJECTED', decidedAt: now, comment: 'Execution ended' },
        });
      }
      await tx.executionLock.deleteMany({ where: { workflowId: exec.workflowId, executionId } });
      return true;
    });
    if (!changed) return;
    const finalExec = await prisma.execution.findUniqueOrThrow({ where: { id: executionId } });
    await this.log(
      executionId,
      null,
      status === 'FAILED' ? 'error' : 'info',
      `Execution ${status.toLowerCase()}${opts.errorMessage ? `: ${opts.errorMessage}` : ''}`,
    );
    await this.publishStatus(finalExec);
    if (status === 'FAILED') {
      const wf = await prisma.workflow.findUnique({ where: { id: exec.workflowId }, select: { name: true, ownerId: true } });
      await notify(this.app, {
        userId: wf?.ownerId ?? null,
        level: 'error',
        title: `Execution failed: ${wf?.name ?? 'workflow'}`,
        message: (opts.errorMessage ?? 'Unknown error').slice(0, 500),
        link: `/executions/${executionId}`,
      }).catch(() => undefined);
    }
  }

  async cancel(executionId: string): Promise<Execution> {
    const { prisma } = this.app;
    const exec = await prisma.execution.findUnique({ where: { id: executionId } });
    if (!exec) throw new StudioError('not_found', 'Execution not found');
    if (TERMINAL.has(exec.status)) throw new StudioError('conflict', `Execution is already ${exec.status.toLowerCase()}`);
    if (!exec.cancelRequested) {
      await prisma.execution.update({ where: { id: executionId }, data: { cancelRequested: true } });
      await this.log(
        executionId,
        null,
        'warn',
        'Cancellation requested. External operations already submitted (e.g. video generation, partially uploaded files) cannot be recalled.',
      );
    }
    // Nodes running in this process are aborted now (their in-flight HTTP requests and subprocesses
    // get the abort signal); nodes in other live workers see the flag within a few seconds.
    for (const [key, controller] of this.running) {
      if (key.startsWith(`${executionId}:`)) controller.abort(new StudioError('cancelled', 'Cancelled by user'));
    }
    const running = await prisma.nodeExecution.findMany({ where: { executionId, status: 'RUNNING' } });
    // With the inline driver every live node runs in this process, so a RUNNING node we do not own is
    // orphaned as soon as its last heartbeat is older than two heartbeat intervals.
    const staleMs = this.app.dispatcher instanceof InlineDispatcher ? 2 * NODE_HEARTBEAT_MS : STALE_NODE_MS;
    const orphaned = running.filter((n) => this.isOrphaned(executionId, n, staleMs));
    if (orphaned.length) await this.cancelOrphanedNodes(executionId, orphaned);
    if (exec.status === 'QUEUED' || exec.status === 'WAITING_FOR_APPROVAL' || running.length === orphaned.length) {
      await this.finalize(executionId, 'CANCELLED', { errorMessage: 'Cancelled by user' });
    }
    return prisma.execution.findUniqueOrThrow({ where: { id: executionId } });
  }

  /** Close RUNNING nodes whose worker is gone; nothing is executing them any more. */
  private async cancelOrphanedNodes(executionId: string, nodes: NodeExecution[]): Promise<void> {
    const now = new Date();
    for (const n of nodes) {
      const done = await this.app.prisma.nodeExecution.updateMany({
        where: { id: n.id, status: 'RUNNING', attempt: n.attempt },
        data: {
          status: 'CANCELLED',
          completedAt: now,
          errorMessage: 'Cancelled by user (its worker had stopped responding)',
          durationMs: n.startedAt ? now.getTime() - n.startedAt.getTime() : null,
        },
      });
      if (done.count) {
        await this.log(executionId, n.nodeId, 'warn', 'Node was not running in any live worker — marked cancelled');
        const exec = await this.app.prisma.execution.findUnique({ where: { id: executionId } });
        if (exec) await this.publishNode(exec, n.nodeId, n.nodeType, 'CANCELLED', 'Cancelled by user');
      }
    }
  }

  /**
   * Retry a failed/cancelled execution on the same immutable workflow version.
   * Every node that succeeded is reused as a checkpoint, so e.g. Gemini output
   * and rendered video are not regenerated, and a completed upload is never repeated.
   */
  async retry(executionId: string, userId: string | null, opts: { fromScratchAfter?: string[] } = {}): Promise<CreateExecutionResult> {
    const { prisma } = this.app;
    const original = await prisma.execution.findUnique({
      where: { id: executionId },
      include: { nodes: true, retries: { select: { id: true } } },
    });
    if (!original) throw new StudioError('not_found', 'Execution not found');
    if (!['FAILED', 'CANCELLED'].includes(original.status)) {
      throw new StudioError('conflict', `Only failed or cancelled executions can be retried (status: ${original.status})`);
    }
    const keep = (n: NodeExecution) => n.status === 'SUCCESS' && (!opts.fromScratchAfter || opts.fromScratchAfter.includes(n.nodeId));
    const checkpoints = original.nodes.filter(keep).map((n) => ({
      nodeId: n.nodeId,
      nodeType: n.nodeType,
      output: json(n.output),
      reusedFromId: n.reusedFromId ?? n.id,
    }));
    return this.createExecution({
      workflowId: original.workflowId,
      triggerType: 'RETRY',
      idempotencyKey: `retry:${original.id}:${original.retries.length + 1}`,
      versionId: original.workflowVersionId,
      triggerNodeId: original.triggerNodeId,
      input: (original.input as Record<string, unknown>) ?? {},
      userId,
      retryOfId: original.id,
      checkpoints,
    });
  }

  async resolveApproval(
    approvalId: string,
    decision: 'APPROVED' | 'REJECTED' | 'REGENERATE',
    userId: string,
    overrides: { title?: string; description?: string } = {},
    comment?: string,
  ): Promise<{ executionId: string; regeneratedExecutionId?: string }> {
    const { prisma } = this.app;
    const approval = await prisma.approvalRequest.findUnique({ where: { id: approvalId } });
    if (!approval) throw new StudioError('not_found', 'Approval request not found');
    const claimed = await prisma.approvalRequest.updateMany({
      where: { id: approvalId, status: 'PENDING' },
      data: { status: decision, decidedAt: new Date(), reviewerId: userId, overrides: json(overrides), comment: comment ?? null },
    });
    if (claimed.count === 0) throw new StudioError('conflict', 'This approval was already decided');
    const { executionId, nodeId } = approval;
    const exec = await prisma.execution.findUniqueOrThrow({ where: { id: executionId } });

    if (decision === 'APPROVED') {
      if (approval.generatedVideoId) {
        await prisma.generatedVideo.update({
          where: { id: approval.generatedVideoId },
          data: {
            status: 'APPROVED',
            ...(overrides.title ? { title: overrides.title } : {}),
            ...(overrides.description ? { description: overrides.description } : {}),
          },
        });
      }
      await prisma.nodeExecution.update({
        where: { executionId_nodeId: { executionId, nodeId } },
        data: {
          status: 'SUCCESS',
          completedAt: new Date(),
          output: json({
            approval: { approved: true, reviewerId: userId, decidedAt: new Date().toISOString(), overrides, comment: comment ?? null },
          }),
        },
      });
      const updated = await prisma.execution.update({ where: { id: executionId }, data: { status: 'RUNNING' } });
      await this.extendLock(exec, 2 * 3600_000);
      await this.publishNode(exec, nodeId, 'logic.approval', 'SUCCESS');
      await this.publishStatus(updated);
      await this.log(executionId, nodeId, 'info', 'Approved — resuming from checkpoint');
      await this.app.dispatcher.enqueue('workflow', { kind: 'start', executionId }, { jobId: `resume-${executionId}-${approvalId}` });
      return { executionId };
    }

    if (approval.generatedVideoId)
      await prisma.generatedVideo.update({ where: { id: approval.generatedVideoId }, data: { status: 'REJECTED' } });
    await prisma.nodeExecution.update({
      where: { executionId_nodeId: { executionId, nodeId } },
      data: {
        status: 'FAILED',
        errorMessage: decision === 'REJECTED' ? 'Rejected by reviewer' : 'Regeneration requested',
        completedAt: new Date(),
      },
    });
    await this.finalize(executionId, 'CANCELLED', {
      errorMessage: decision === 'REJECTED' ? 'Publishing rejected by reviewer' : 'Regeneration requested by reviewer',
      failedNodeId: nodeId,
    });
    if (decision === 'REJECTED') return { executionId };

    // Regenerate: keep the trigger and prompt (same topic), regenerate everything from the AI step on.
    const nodes = await prisma.nodeExecution.findMany({ where: { executionId, status: 'SUCCESS' } });
    const keepIds = nodes.filter((n) => getNodeDefinition(n.nodeType)?.isTrigger || n.nodeType === 'input.prompt').map((n) => n.nodeId);
    const result = await this.retry(executionId, userId, { fromScratchAfter: keepIds });
    return { executionId, regeneratedExecutionId: result.execution.id };
  }

  /**
   * Recovery sweep (worker startup + periodic): re-dispatch work that was lost
   * when a process died, finish cancellations whose worker is gone, and time
   * out executions that exceeded their limit. A RUNNING node counts as lost
   * once its heartbeat is older than STALE_NODE_MS; it is retried (bounded by
   * the node's retry policy) or, if cancellation was requested, closed.
   */
  async recover(): Promise<{ requeued: number; timedOut: number; cancelled: number }> {
    const { prisma } = this.app;
    let requeued = 0;
    let timedOut = 0;
    let cancelled = 0;
    const staleQueued = await prisma.execution.findMany({
      where: { status: 'QUEUED', createdAt: { lt: new Date(Date.now() - 2 * 60_000) } },
      select: { id: true },
      take: 100,
    });
    for (const e of staleQueued) {
      await this.app.dispatcher.enqueue('workflow', { kind: 'start', executionId: e.id }, { jobId: `start-${e.id}-recover-${Date.now()}` });
      requeued++;
    }
    const active = await prisma.execution.findMany({
      where: { status: { in: ['RUNNING', 'WAITING_FOR_PROVIDER'] } },
      include: { nodes: true, workflowVersion: { select: { settings: true, nodes: true } } },
      take: 200,
    });
    for (const e of active) {
      const settings = workflowSettingsSchema.parse(e.workflowVersion.settings ?? {});
      const versionNodes = (e.workflowVersion.nodes as { id: string; data?: { config?: unknown } }[] | null) ?? [];
      const configs = new Map(versionNodes.map((vn) => [vn.id, vn.data?.config]));
      if (e.cancelRequested) {
        // A cancel whose worker is gone: close orphaned nodes, then finish as CANCELLED (releases the lock).
        const orphaned = e.nodes.filter((n) => this.isOrphaned(e.id, n));
        if (orphaned.length) await this.cancelOrphanedNodes(e.id, orphaned);
        if (orphaned.length === e.nodes.filter((n) => n.status === 'RUNNING').length) {
          await this.finalize(e.id, 'CANCELLED', { errorMessage: 'Cancelled by user' });
          cancelled++;
        }
        continue;
      }
      if (e.startedAt && Date.now() - e.startedAt.getTime() > settings.executionTimeoutMinutes * 60_000) {
        await this.finalize(e.id, 'FAILED', { errorMessage: `Execution exceeded its ${settings.executionTimeoutMinutes} minute limit` });
        timedOut++;
        continue;
      }
      for (const n of e.nodes) {
        const def = getNodeDefinition(n.nodeType);
        if (!def) continue;
        // The node's configured retry policy (e.g. Gemini's waiting time) also applies after a restart.
        const policy = retryPolicyFor(def, configs.get(n.nodeId));
        const idleMs = Date.now() - n.updatedAt.getTime();
        if (this.isOrphaned(e.id, n)) {
          // The worker running this node died (crash, restart, lost database connection): its heartbeat stopped.
          if (n.attempt >= policy.maxAttempts) {
            const message = `Worker stopped responding during attempt ${n.attempt} of ${policy.maxAttempts}`;
            const closed = await prisma.nodeExecution.updateMany({
              where: { id: n.id, status: 'RUNNING', attempt: n.attempt },
              data: { status: 'FAILED', errorMessage: message, errorKind: 'timeout', completedAt: new Date() },
            });
            if (closed.count) {
              await this.log(e.id, n.nodeId, 'error', `${def.displayName} failed: ${message}`);
              await this.finalize(e.id, 'FAILED', { errorMessage: `${def.displayName}: ${message}`, failedNodeId: n.nodeId });
              timedOut++;
            }
            break;
          }
          const reset = await prisma.nodeExecution.updateMany({
            where: { id: n.id, status: 'RUNNING', attempt: n.attempt },
            data: { status: 'PENDING', errorMessage: 'Worker stopped responding', errorKind: 'timeout' },
          });
          if (reset.count === 0) continue;
          await this.log(
            e.id,
            n.nodeId,
            'warn',
            `Worker stopped responding — resuming (attempt ${n.attempt + 1} of ${policy.maxAttempts})` +
              (n.nodeType === 'publish.youtube' ? '. The saved YouTube session is checked first, so nothing is uploaded twice.' : ''),
          );
          await this.app.dispatcher.enqueue(
            def.queue,
            { kind: 'node', executionId: e.id, nodeId: n.nodeId, attempt: n.attempt + 1 },
            { jobId: `node-${e.id}-${n.nodeId}-${n.attempt + 1}-r${Date.now()}` },
          );
          requeued++;
        } else if (
          n.status === 'PENDING' &&
          // A delayed retry (provider busy, backoff) is due only at retryAt; a little grace lets the
          // in-process timer fire first. Without retryAt, a PENDING node idle for 2 min was lost.
          (n.retryAt ? Date.now() > n.retryAt.getTime() + RETRY_GRACE_MS : idleMs > 2 * 60_000)
        ) {
          await this.app.dispatcher.enqueue(
            def.queue,
            { kind: 'node', executionId: e.id, nodeId: n.nodeId, attempt: n.attempt + 1 },
            { jobId: `node-${e.id}-${n.nodeId}-${n.attempt + 1}-r${Date.now()}` },
          );
          requeued++;
        }
      }
      if (!e.nodes.some((n) => n.status === 'RUNNING' || n.status === 'PENDING')) await this.advance(e.id);
    }
    return { requeued, timedOut, cancelled };
  }

  // -------------------------------------------------------------------------
  // Logging & events
  // -------------------------------------------------------------------------

  async log(
    executionId: string,
    nodeId: string | null,
    level: LogLevel,
    message: string,
    metadata?: Record<string, unknown>,
    nodeExecutionId?: string,
  ): Promise<void> {
    const clean = redactString(message).slice(0, 4000);
    try {
      const exec = await this.app.prisma.executionLog.create({
        data: {
          executionId,
          nodeId,
          level,
          message: clean,
          ...(nodeExecutionId ? { nodeExecutionId } : {}),
          ...(metadata ? { metadata: json(scrub(metadata)) } : {}),
        },
        select: { execution: { select: { workflowId: true } } },
      });
      await this.app.events.publish({
        type: 'log',
        executionId,
        workflowId: exec.execution.workflowId,
        nodeId,
        level,
        message: clean,
        at: new Date().toISOString(),
      });
    } catch (err) {
      logger.warn({ err, executionId }, 'failed to write execution log');
    }
  }

  async publishStatus(e: Pick<Execution, 'id' | 'workflowId' | 'status' | 'errorMessage'>): Promise<void> {
    await this.app.events.publish({
      type: 'execution.status',
      executionId: e.id,
      workflowId: e.workflowId,
      status: e.status,
      errorMessage: e.errorMessage,
      at: new Date().toISOString(),
    });
  }

  private async publishNode(
    e: Pick<Execution, 'id' | 'workflowId'>,
    nodeId: string,
    nodeType: string,
    status: NodeStatus,
    errorMessage: string | null = null,
    durationMs: number | null = null,
    extra: { detail?: NodeStatusDetail | null; retryAt?: string | null } = {},
  ): Promise<void> {
    await this.app.events.publish({
      type: 'node.status',
      executionId: e.id,
      workflowId: e.workflowId,
      nodeId,
      nodeType,
      status,
      errorMessage,
      durationMs,
      detail: extra.detail ?? null,
      retryAt: extra.retryAt ?? null,
      at: new Date().toISOString(),
    });
  }

  /** Expose the plan for tests/inspection. */
  async planFor(executionId: string): Promise<ExecutionPlan | null> {
    return (await this.loadState(executionId))?.plan ?? null;
  }
}

function formatDelay(ms: number): string {
  if (ms < 90_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return `${Math.round(ms / 60_000)} min`;
}

/** Keep persisted node inputs small: large arrays are summarised. */
function summariseInput(input: Record<string, unknown>): Record<string, unknown> {
  const text = JSON.stringify(input);
  if (text.length < 50_000) return input;
  return Object.fromEntries(
    Object.entries(input).map(([k, v]) => {
      const s = JSON.stringify(v) ?? '';
      return [k, s.length > 10_000 ? { __summary: `${s.length} bytes omitted` } : v];
    }),
  );
}
