import { Router, type Request } from 'express';
import { EXECUTION_CHANNEL_PREFIX, EXECUTION_STATUSES, StudioError, TRIGGER_TYPES, paginationQuerySchema } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { ExecutionRuntime } from '../engine/runtime.js';
import { readOrWrite } from '../http/auth.js';
import { openSse, ownerScope, paginated, param, parse, user } from '../http/util.js';
import { audit } from '../services/audit.js';

const listQuery = paginationQuerySchema.extend({
  workflowId: z.string().max(64).optional(),
  status: z.enum(EXECUTION_STATUSES).optional(),
  triggerType: z.enum(TRIGGER_TYPES).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export async function loadExecution(app: AppContext, req: Request, id: string) {
  const scope = ownerScope(req);
  const e = await app.prisma.execution.findFirst({
    where: { id, ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}) },
    include: {
      workflow: { select: { id: true, name: true, ownerId: true } },
      workflowVersion: { select: { id: true, version: true, nodes: true, edges: true } },
    },
  });
  if (!e) throw new StudioError('not_found', 'Execution not found');
  return e;
}

export function executionsRouter(app: AppContext, runtime: ExecutionRuntime): Router {
  const r = Router();
  r.use(readOrWrite);

  r.get('/', async (req, res) => {
    const q = parse(listQuery, req.query);
    const scope = ownerScope(req);
    const where = {
      ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}),
      ...(q.workflowId ? { workflowId: q.workflowId } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.triggerType ? { triggerType: q.triggerType } : {}),
      ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
    };
    const sortable = new Set(['createdAt', 'duration', 'estimatedCost', 'status']);
    const [items, total] = await Promise.all([
      app.prisma.execution.findMany({
        where,
        orderBy: { [q.sort && sortable.has(q.sort) ? q.sort : 'createdAt']: q.order },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: {
          workflow: { select: { id: true, name: true } },
          video: { select: { id: true, title: true } },
          youtubeUploads: {
            select: { youtubeVideoId: true, youtubeUrl: true, uploadStatus: true, publicationStatus: true, isSimulated: true },
          },
        },
      }),
      app.prisma.execution.count({ where }),
    ]);
    // Additive fields for the Executions table: retries (extra attempts over all nodes) and the
    // failed node's type. One query for the page, limited to rows that matter.
    const nodeRows = items.length
      ? await app.prisma.nodeExecution.findMany({
          where: { executionId: { in: items.map((e) => e.id) }, OR: [{ attempt: { gt: 1 } }, { status: 'FAILED' }] },
          select: { executionId: true, nodeId: true, nodeType: true, attempt: true, status: true },
        })
      : [];
    res.json(
      paginated(
        items.map((e) => {
          const rows = nodeRows.filter((n) => n.executionId === e.id);
          const failed = rows.find((n) => n.nodeId === e.failedNodeId) ?? rows.find((n) => n.status === 'FAILED');
          return {
            ...e,
            retryCount: rows.reduce((sum, n) => sum + Math.max(0, n.attempt - 1), 0),
            failedNodeType: failed?.nodeType ?? null,
          };
        }),
        total,
        q.page,
        q.pageSize,
      ),
    );
  });

  r.get('/:id', async (req, res) => {
    const e = await loadExecution(app, req, param(req, 'id'));
    const [nodes, video, uploads, approvals, usage] = await Promise.all([
      app.prisma.nodeExecution.findMany({ where: { executionId: e.id }, orderBy: { createdAt: 'asc' } }),
      app.prisma.generatedVideo.findUnique({ where: { executionId: e.id } }),
      app.prisma.youTubeUpload.findMany({ where: { executionId: e.id }, omit: { uploadSession: true } }),
      app.prisma.approvalRequest.findMany({ where: { executionId: e.id } }),
      app.prisma.apiUsage.findMany({ where: { executionId: e.id }, orderBy: { createdAt: 'asc' } }),
    ]);
    res.json({
      ...e,
      nodes,
      video,
      uploads: uploads.map((u) => ({ ...u, bytesUploaded: Number(u.bytesUploaded), totalBytes: Number(u.totalBytes) })),
      approvals,
      usage,
    });
  });

  r.get('/:id/logs', async (req, res) => {
    const e = await loadExecution(app, req, param(req, 'id'));
    const q = parse(
      z.object({
        nodeId: z.string().max(64).optional(),
        level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
        limit: z.coerce.number().int().min(1).max(2000).default(500),
      }),
      req.query,
    );
    const logs = await app.prisma.executionLog.findMany({
      where: { executionId: e.id, ...(q.nodeId ? { nodeId: q.nodeId } : {}), ...(q.level ? { level: q.level } : {}) },
      orderBy: { timestamp: 'asc' },
      take: q.limit,
    });
    res.json({ items: logs });
  });

  r.get('/:id/nodes', async (req, res) => {
    const e = await loadExecution(app, req, param(req, 'id'));
    res.json({ items: await app.prisma.nodeExecution.findMany({ where: { executionId: e.id }, orderBy: { createdAt: 'asc' } }) });
  });

  r.post('/:id/retry', async (req, res) => {
    const e = await loadExecution(app, req, param(req, 'id'));
    const u = user(req);
    const result = await runtime.retry(e.id, u.id);
    await audit(app, {
      userId: u.id,
      action: 'execution.retry',
      resourceType: 'execution',
      resourceId: e.id,
      metadata: { newExecutionId: result.execution.id },
    });
    res.status(result.created ? 202 : 200).json({ execution: result.execution });
  });

  r.post('/:id/cancel', async (req, res) => {
    const e = await loadExecution(app, req, param(req, 'id'));
    const u = user(req);
    const updated = await runtime.cancel(e.id);
    await audit(app, { userId: u.id, action: 'execution.cancel', resourceType: 'execution', resourceId: e.id });
    res.json({ execution: updated });
  });

  /** Live execution events (SSE). The browser reconnects automatically. */
  r.get('/:id/events', async (req, res) => {
    const e = await loadExecution(app, req, param(req, 'id'));
    const sse = openSse(req, res);
    sse.send({ type: 'snapshot', executionId: e.id, status: e.status });
    const unsubscribe = app.events.subscribe(EXECUTION_CHANNEL_PREFIX + e.id, (event) => sse.send(event));
    sse.onClose(unsubscribe);
  });

  return r;
}
