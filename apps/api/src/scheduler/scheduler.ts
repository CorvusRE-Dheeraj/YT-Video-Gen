import type { Workflow } from '@prisma/client';
import { getNodeDefinition, scheduleTriggerConfig } from '@studio/node-registry';
import type { WorkflowNode } from '@studio/shared';
import { type RepeatSpec, nextRunTimes, scheduledIdempotencyKey, toRepeatSpec } from '@studio/workflow-engine';
import type { AppContext } from '../context.js';
import type { ExecutionRuntime } from '../engine/runtime.js';
import { logger } from '../lib/logger.js';
import { BullDispatcher } from '../queues/dispatcher.js';

/**
 * Scheduling.
 *
 * BullMQ mode: each active workflow owns one BullMQ *job scheduler* with the id
 * `wf-<workflowId>`. Upserting is idempotent, so any number of API/worker
 * instances can sync without creating duplicate schedules, and Redis keeps the
 * schedule across restarts.
 *
 * Inline mode (no Redis): a database poller fires due schedules; the
 * conditional update on nextRunAt makes it safe with several instances.
 *
 * Both paths create executions with a slot-based idempotency key, which is
 * unique in PostgreSQL — the final guarantee against duplicate runs.
 *
 * Downtime behaviour: missed slots are NOT back-filled. After a restart at
 * most one overdue run fires immediately, then the normal cadence resumes.
 */

export const schedulerId = (workflowId: string) => `wf-${workflowId}`;

export function scheduleNodeOf(nodes: WorkflowNode[]): WorkflowNode | undefined {
  return nodes.find((n) => n.type === 'trigger.schedule' && !n.data.disabled && getNodeDefinition(n.type));
}

export function specForNode(node: WorkflowNode, defaultTz: string): RepeatSpec | null {
  const cfg = scheduleTriggerConfig.parse({ timezone: defaultTz, ...(node.data.config ?? {}) });
  if (!cfg.enabled) return null;
  return toRepeatSpec(cfg);
}

/** Bring the persisted schedule and the queue scheduler in line with the workflow's active version. */
export async function syncSchedule(app: AppContext, workflowId: string): Promise<void> {
  const { prisma } = app;
  const wf = await prisma.workflow.findUnique({ where: { id: workflowId }, include: { activeVersion: true } });
  const node = wf?.status === 'ACTIVE' && wf.activeVersion ? scheduleNodeOf(wf.activeVersion.nodes as WorkflowNode[]) : undefined;
  const spec = node ? specForNode(node, app.env.DEFAULT_TIMEZONE) : null;

  if (!wf || !node || !spec) {
    if (wf) await prisma.workflowSchedule.updateMany({ where: { workflowId }, data: { enabled: false, nextRunAt: null } });
    if (app.dispatcher instanceof BullDispatcher) {
      await app.dispatcher
        .queue('workflow')
        .removeJobScheduler(schedulerId(workflowId))
        .catch(() => false);
    }
    return;
  }

  const nextRunAt = nextRunTimes(spec, new Date(), 1)[0] ?? null;
  const cfg = node.data.config as Record<string, unknown>;
  const data = {
    nodeId: node.id,
    mode: String(cfg.mode ?? 'interval'),
    interval: typeof cfg.interval === 'number' ? cfg.interval : null,
    intervalUnit: typeof cfg.intervalUnit === 'string' ? cfg.intervalUnit : null,
    cronExpression: typeof cfg.cronExpression === 'string' ? cfg.cronExpression : null,
    pattern: spec.pattern ?? null,
    everyMs: spec.every ?? null,
    timezone: spec.tz,
    description: spec.description,
    startDate: spec.startDate ?? null,
    enabled: true,
    nextRunAt,
  };
  await prisma.workflowSchedule.upsert({ where: { workflowId }, create: { workflowId, ...data }, update: data });

  if (app.dispatcher instanceof BullDispatcher) {
    await app.dispatcher
      .queue('workflow')
      .upsertJobScheduler(
        schedulerId(workflowId),
        spec.pattern
          ? { pattern: spec.pattern, tz: spec.tz, ...(spec.startDate ? { startDate: spec.startDate } : {}) }
          : { every: spec.every!, ...(spec.startDate ? { startDate: spec.startDate } : {}) },
        { name: 'scheduled-run', data: { kind: 'scheduled-run', workflowId }, opts: { removeOnComplete: 100, removeOnFail: 500 } },
      );
  }
  logger.info({ workflowId, schedule: spec.description, nextRunAt }, 'schedule synced');
}

/** Called when a schedule fires (from BullMQ or the DB poller). */
export async function fireScheduledRun(app: AppContext, runtime: ExecutionRuntime, workflowId: string, slot: Date): Promise<void> {
  const { prisma } = app;
  const wf: Workflow | null = await prisma.workflow.findUnique({ where: { id: workflowId } });
  if (!wf || wf.status !== 'ACTIVE' || !wf.activeVersionId) {
    logger.info({ workflowId }, 'schedule fired for inactive workflow — removing');
    await syncSchedule(app, workflowId);
    return;
  }
  const schedule = await prisma.workflowSchedule.findUnique({ where: { workflowId } });
  let nextRunAt: Date | null = null;
  if (schedule) {
    const spec: RepeatSpec = {
      ...(schedule.pattern ? { pattern: schedule.pattern } : {}),
      ...(schedule.everyMs ? { every: schedule.everyMs } : {}),
      tz: schedule.timezone,
      ...(schedule.startDate ? { startDate: schedule.startDate } : {}),
      description: schedule.description ?? '',
    };
    nextRunAt = nextRunTimes(spec, new Date(Math.max(Date.now(), slot.getTime() + 1000)), 1)[0] ?? null;
    await prisma.workflowSchedule.update({ where: { workflowId }, data: { lastRunAt: slot, nextRunAt } });
  }
  const { execution, created } = await runtime.createExecution({
    workflowId,
    triggerType: 'SCHEDULE',
    idempotencyKey: scheduledIdempotencyKey(workflowId, slot),
    versionId: wf.activeVersionId,
    ...(schedule?.nodeId ? { triggerNodeId: schedule.nodeId } : {}),
    scheduledAt: slot,
  });
  logger.info({ workflowId, executionId: execution.id, created, status: execution.status }, 'scheduled run');
}

/** Slot time for a BullMQ job-scheduler job (id format "repeat:<scheduler>:<millis>"). */
export function slotFromJob(jobId: string | undefined, fallbackMs: number): Date {
  const m = /:(\d{12,})$/.exec(jobId ?? '');
  const ms = m?.[1] ? Number(m[1]) : fallbackMs;
  // Normalise to the minute so the idempotency key is stable.
  return new Date(Math.floor(ms / 60_000) * 60_000);
}

/** Database-driven scheduler for the inline queue driver. */
export function startDbPollingScheduler(app: AppContext, runtime: ExecutionRuntime, intervalMs = 15_000): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const due = await app.prisma.workflowSchedule.findMany({ where: { enabled: true, nextRunAt: { lte: new Date() } }, take: 50 });
      for (const s of due) {
        if (!s.nextRunAt) continue;
        // Claim the slot atomically: only one poller moves nextRunAt forward.
        const claimed = await app.prisma.workflowSchedule.updateMany({
          where: { id: s.id, nextRunAt: s.nextRunAt },
          data: { nextRunAt: new Date(s.nextRunAt.getTime() + 1) },
        });
        if (claimed.count === 0) continue;
        await fireScheduledRun(app, runtime, s.workflowId, new Date(Math.floor(s.nextRunAt.getTime() / 60_000) * 60_000)).catch(
          (err: unknown) => logger.error({ err, workflowId: s.workflowId }, 'scheduled run failed'),
        );
      }
    } catch (err) {
      logger.error({ err }, 'schedule poll failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  void tick();
  return () => clearInterval(timer);
}

/** Re-register schedules for every active workflow (startup / Redis data loss). */
export async function syncAllSchedules(app: AppContext): Promise<number> {
  const active = await app.prisma.workflow.findMany({ where: { status: 'ACTIVE' }, select: { id: true } });
  for (const w of active)
    await syncSchedule(app, w.id).catch((err: unknown) => logger.error({ err, workflowId: w.id }, 'schedule sync failed'));
  return active.length;
}
