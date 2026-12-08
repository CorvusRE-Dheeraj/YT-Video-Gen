import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Execution, NodeExecution, Prisma, TriggerType, WorkflowVersion } from '@prisma/client';
import { getNodeDefinition, parseNodeConfig } from '@studio/node-registry';
import {
  type ExecutionStatus,
  type LogLevel,
  type NodeStatus,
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
import { decryptCredential } from '../services/credentials.js';
import { notify } from '../services/notifications.js';
import { getBudget, getMode, getPricing } from '../services/system-config.js';
import { assertWithinBudget, recordUsage, videosGeneratedToday } from '../services/usage.js';
import { ensureVersion } from '../services/workflow-versions.js';
import type { NodeContext, NodeHandler } from './types.js';

const TERMINAL = new Set<ExecutionStatus>(TERMINAL_EXECUTION_STATUSES);
const NODE_DONE = new Set<NodeStatus>(['SUCCESS', 'SKIPPED', 'FAILED', 'CANCELLED']);
const APPROVAL_LOCK_MS = 7 * 24 * 3600_000;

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
  constructor(
    private readonly app: AppContext,
    private readonly handlers: Record<string, NodeHandler>,
  ) {}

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

    const creds = await prisma.credential.findMany({ where: { ownerId: workflow.ownerId }, select: { id: true, provider: true } });
    const validation = validateWorkflow(def, { demoMode: mode.demoMode, credentials: new Map(creds.map((c) => [c.id, c.provider])) });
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

    const claimed = await prisma.nodeExecution.updateMany({
      where: { id: row.id, status: { in: ['PENDING', 'RUNNING'] }, attempt: { lt: attempt } },
      data: { status: 'RUNNING', attempt, startedAt: new Date(), errorMessage: null, errorKind: null, progress: 0 },
    });
    if (claimed.count === 0) return;
    await this.publishNode(execution, nodeId, node.type, 'RUNNING');
    await this.extendLock(execution, def.settings.executionTimeoutMinutes * 60_000);

    const input = buildNodeInput(plan, nodeId, states);
    const triggerRow = execution.nodes.find((n) => n.nodeId === execution.triggerNodeId);
    const started = Date.now();
    const controller = new AbortController();
    const workDir = path.join(this.app.workDir, executionId, `${nodeId}-${attempt}`);
    let timeout: NodeJS.Timeout | undefined;
    let cancelPoll: NodeJS.Timeout | undefined;

    try {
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
      });

      timeout = setTimeout(
        () =>
          controller.abort(new StudioError('timeout', `${nodeDef.displayName} timed out after ${Math.round(nodeDef.timeoutMs / 1000)}s`)),
        nodeDef.timeoutMs,
      );
      cancelPoll = setInterval(() => {
        void prisma.execution
          .findUnique({ where: { id: executionId }, select: { cancelRequested: true } })
          .then((e) => {
            if (e?.cancelRequested) controller.abort(new StudioError('cancelled', 'Cancelled by user'));
          })
          .catch(() => undefined);
      }, 3000);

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

      await prisma.nodeExecution.update({
        where: { id: row.id },
        data: { status: 'SUCCESS', output: json(scrub(result.output)), completedAt: new Date(), durationMs, progress: 1 },
      });
      await this.publishNode(execution, nodeId, node.type, 'SUCCESS', null, durationMs);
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
      const decision = decideRetry(err, attempt, nodeDef.retry);
      if (decision.retry) {
        await prisma.nodeExecution.update({
          where: { id: row.id },
          data: { status: 'PENDING', errorMessage: message, errorKind: err.kind, durationMs },
        });
        await this.log(executionId, nodeId, 'warn', `${message} — ${decision.reason} in ${Math.round(decision.delayMs / 1000)}s`);
        await this.publishNode(execution, nodeId, node.type, 'PENDING', message, durationMs);
        await this.app.dispatcher.enqueue(
          nodeDef.queue,
          { kind: 'node', executionId, nodeId, attempt: attempt + 1 },
          { delayMs: decision.delayMs },
        );
        return;
      }
      await prisma.nodeExecution.update({
        where: { id: row.id },
        data: { status: 'FAILED', errorMessage: message, errorKind: err.kind, completedAt: new Date(), durationMs },
      });
      await this.log(executionId, nodeId, 'error', `${nodeDef.displayName} failed: ${message}`, { kind: err.kind, attempt });
      await this.publishNode(execution, nodeId, node.type, 'FAILED', message, durationMs);
      await this.finalize(executionId, 'FAILED', { errorMessage: `${nodeDef.displayName}: ${message}`, failedNodeId: nodeId });
    } finally {
      if (timeout) clearTimeout(timeout);
      if (cancelPoll) clearInterval(cancelPoll);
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
  }): NodeContext {
    const app = this.app;
    const writeLog = this.log.bind(this);
    const publishStatus = this.publishStatus.bind(this);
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
    const res = await prisma.execution.updateMany({
      where: { id: executionId, status: { notIn: [...TERMINAL] } },
      data: {
        status,
        completedAt: now,
        duration: exec.startedAt ? now.getTime() - exec.startedAt.getTime() : null,
        errorMessage: opts.errorMessage ? redactString(opts.errorMessage).slice(0, 2000) : null,
        failedNodeId: opts.failedNodeId ?? null,
      },
    });
    if (res.count === 0) return;
    if (status !== 'SUCCESS') {
      await prisma.nodeExecution.updateMany({
        where: { executionId, status: { in: ['PENDING', 'RUNNING', 'WAITING'] } },
        data: { status: 'CANCELLED', completedAt: now },
      });
      await prisma.generatedVideo.updateMany({ where: { executionId, status: 'GENERATING' }, data: { status: 'FAILED' } });
      await prisma.approvalRequest.updateMany({
        where: { executionId, status: 'PENDING' },
        data: { status: 'REJECTED', decidedAt: now, comment: 'Execution ended' },
      });
    }
    await prisma.executionLock.deleteMany({ where: { workflowId: exec.workflowId, executionId } });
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
    await prisma.execution.update({ where: { id: executionId }, data: { cancelRequested: true } });
    await this.log(
      executionId,
      null,
      'warn',
      'Cancellation requested. External operations already submitted (e.g. video generation, partially uploaded files) cannot be recalled.',
    );
    const running = await prisma.nodeExecution.count({ where: { executionId, status: 'RUNNING' } });
    if (exec.status === 'QUEUED' || exec.status === 'WAITING_FOR_APPROVAL' || running === 0) {
      await this.finalize(executionId, 'CANCELLED', { errorMessage: 'Cancelled by user' });
    }
    return prisma.execution.findUniqueOrThrow({ where: { id: executionId } });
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
   * when a process died, and time out executions that exceeded their limit.
   */
  async recover(): Promise<{ requeued: number; timedOut: number }> {
    const { prisma } = this.app;
    let requeued = 0;
    let timedOut = 0;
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
      include: { nodes: true, workflowVersion: { select: { settings: true } } },
      take: 200,
    });
    for (const e of active) {
      const settings = workflowSettingsSchema.parse(e.workflowVersion.settings ?? {});
      if (e.startedAt && Date.now() - e.startedAt.getTime() > settings.executionTimeoutMinutes * 60_000) {
        await this.finalize(e.id, 'FAILED', { errorMessage: `Execution exceeded its ${settings.executionTimeoutMinutes} minute limit` });
        timedOut++;
        continue;
      }
      for (const n of e.nodes) {
        const def = getNodeDefinition(n.nodeType);
        if (!def) continue;
        const idleMs = Date.now() - n.updatedAt.getTime();
        if (n.status === 'RUNNING' && idleMs > def.timeoutMs + 60_000) {
          // The worker running this node died: treat as a timed-out attempt.
          await prisma.nodeExecution.update({
            where: { id: n.id },
            data: { status: 'PENDING', errorMessage: 'Worker stopped responding', errorKind: 'timeout' },
          });
          await this.app.dispatcher.enqueue(def.queue, { kind: 'node', executionId: e.id, nodeId: n.nodeId, attempt: n.attempt + 1 });
          requeued++;
        } else if (n.status === 'PENDING' && idleMs > 2 * 60_000) {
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
    return { requeued, timedOut };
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
      at: new Date().toISOString(),
    });
  }

  /** Expose the plan for tests/inspection. */
  async planFor(executionId: string): Promise<ExecutionPlan | null> {
    return (await this.loadState(executionId))?.plan ?? null;
  }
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
