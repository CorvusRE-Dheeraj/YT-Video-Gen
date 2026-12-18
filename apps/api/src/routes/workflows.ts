import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { automationInfo } from '@studio/node-registry';
import { StudioError, paginationQuerySchema, workflowDefinitionSchema, workflowExportSchema } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { ExecutionRuntime } from '../engine/runtime.js';
import { readOrWrite } from '../http/auth.js';
import { ownerScope, paginated, param, parse, user } from '../http/util.js';
import { json } from '../lib/prisma.js';
import { audit } from '../services/audit.js';
import { blankWorkflow, defaultVideoWorkflow } from '../services/workflow-templates.js';
import {
  activateWorkflow,
  deactivateWorkflow,
  definitionOfWorkflow,
  exportWorkflow,
  loadWorkflow,
  sanitizeImportedDefinition,
  saveWorkflow,
  upcomingRuns,
  validateForOwner,
} from '../services/workflows.js';

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  template: z.enum(['blank', 'video-youtube']).default('video-youtube'),
  definition: workflowDefinitionSchema.optional(),
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  definition: workflowDefinitionSchema.optional(),
});

const executeSchema = z.object({
  variables: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(2000)).default({}),
  /** Client-generated id for double-submit protection. */
  requestId: z.string().uuid().optional(),
});

const listQuery = paginationQuerySchema.extend({
  search: z.string().max(100).optional(),
  status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE']).optional(),
});

export function workflowsRouter(app: AppContext, runtime: ExecutionRuntime): Router {
  const r = Router();
  r.use(readOrWrite);

  r.get('/', async (req, res) => {
    const q = parse(listQuery, req.query);
    const where = {
      ...ownerScope(req),
      status: q.status ?? { not: 'ARCHIVED' as const },
      ...(q.search ? { name: { contains: q.search, mode: 'insensitive' as const } } : {}),
    };
    const [items, total] = await Promise.all([
      app.prisma.workflow.findMany({
        where,
        orderBy: { [q.sort === 'name' ? 'name' : 'updatedAt']: q.order },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: {
          schedule: true,
          executions: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, status: true, createdAt: true } },
          _count: { select: { executions: true } },
        },
      }),
      app.prisma.workflow.count({ where }),
    ]);
    res.json(
      paginated(
        items.map((w) => ({
          id: w.id,
          name: w.name,
          description: w.description,
          status: w.status,
          isDemo: w.isDemo,
          nodeCount: Array.isArray(w.nodes) ? w.nodes.length : 0,
          // Additive fields for the simplified Create Video / Automation pages (studio, hasSchedule,
          // scheduleTrigger, publicUpload). Existing clients ignore them.
          ...automationInfo(definitionOfWorkflow(w)),
          schedule: w.schedule
            ? {
                enabled: w.schedule.enabled,
                description: w.schedule.description,
                nextRunAt: w.schedule.nextRunAt,
                lastRunAt: w.schedule.lastRunAt,
              }
            : null,
          lastExecution: w.executions[0] ?? null,
          executionCount: w._count.executions,
          createdAt: w.createdAt,
          updatedAt: w.updatedAt,
        })),
        total,
        q.page,
        q.pageSize,
      ),
    );
  });

  r.post('/', async (req, res) => {
    const body = parse(createSchema, req.body);
    const u = user(req);
    const def =
      body.definition ??
      (body.template === 'blank' ? blankWorkflow(app.env.DEFAULT_TIMEZONE) : defaultVideoWorkflow({ timezone: app.env.DEFAULT_TIMEZONE }));
    const wf = await app.prisma.workflow.create({
      data: {
        name: body.name,
        description: body.description ?? null,
        ownerId: u.id,
        nodes: json(def.nodes),
        edges: json(def.edges),
        settings: json(def.settings),
      },
    });
    await audit(app, { userId: u.id, action: 'workflow.create', resourceType: 'workflow', resourceId: wf.id });
    res.status(201).json({ ...wf, definition: definitionOfWorkflow(wf) });
  });

  r.post('/import', async (req, res) => {
    const body = parse(workflowExportSchema, req.body);
    const def = sanitizeImportedDefinition(body.workflow.definition);
    const u = user(req);
    const wf = await app.prisma.workflow.create({
      data: {
        name: `${body.workflow.name} (imported)`.slice(0, 120),
        description: body.workflow.description ?? null,
        ownerId: u.id,
        nodes: json(def.nodes),
        edges: json(def.edges),
        settings: json(def.settings),
      },
    });
    await audit(app, { userId: u.id, action: 'workflow.import', resourceType: 'workflow', resourceId: wf.id });
    res.status(201).json({ ...wf, definition: definitionOfWorkflow(wf) });
  });

  r.get('/:id', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const [schedule, activeVersion, versions] = await Promise.all([
      app.prisma.workflowSchedule.findUnique({ where: { workflowId: wf.id } }),
      wf.activeVersionId
        ? app.prisma.workflowVersion.findUnique({ where: { id: wf.activeVersionId }, select: { id: true, version: true, createdAt: true } })
        : null,
      app.prisma.workflowVersion.count({ where: { workflowId: wf.id } }),
    ]);
    const def = definitionOfWorkflow(wf);
    res.json({
      ...wf,
      definition: def,
      schedule,
      activeVersion,
      versionCount: versions,
      upcomingRuns: upcomingRuns(def, app.env.DEFAULT_TIMEZONE),
    });
  });

  r.put('/:id', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const body = parse(updateSchema, req.body);
    const result = await saveWorkflow(app, wf, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.definition ? { definition: body.definition } : {}),
    });
    await audit(app, {
      userId: user(req).id,
      action: 'workflow.update',
      resourceType: 'workflow',
      resourceId: wf.id,
      metadata: { activeVersionUpdated: result.activeVersionUpdated },
    });
    res.json({
      // `definition` is additive (same shape as GET /workflows/:id) so clients can keep editing the saved state.
      workflow: { ...result.workflow, definition: definitionOfWorkflow(result.workflow) },
      validation: result.validation,
      activeVersionUpdated: result.activeVersionUpdated,
    });
  });

  r.delete('/:id', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    await deactivateWorkflow(app, wf);
    // Archive rather than hard delete so execution history and videos remain auditable.
    await app.prisma.workflow.update({ where: { id: wf.id }, data: { status: 'ARCHIVED', activeVersionId: null } });
    await audit(app, { userId: user(req).id, action: 'workflow.delete', resourceType: 'workflow', resourceId: wf.id });
    res.status(204).end();
  });

  r.post('/:id/activate', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const result = await activateWorkflow(app, wf);
    await audit(app, { userId: user(req).id, action: 'workflow.activate', resourceType: 'workflow', resourceId: wf.id });
    const schedule = await app.prisma.workflowSchedule.findUnique({ where: { workflowId: wf.id } });
    res.json({ workflow: result.workflow, schedule, validation: result.validation });
  });

  r.post('/:id/deactivate', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const updated = await deactivateWorkflow(app, wf);
    await audit(app, { userId: user(req).id, action: 'workflow.deactivate', resourceType: 'workflow', resourceId: wf.id });
    res.json({ workflow: updated });
  });

  r.post('/:id/validate', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const def = req.body && typeof req.body === 'object' && 'nodes' in req.body ? req.body : definitionOfWorkflow(wf);
    res.json(await validateForOwner(app, def, wf.ownerId));
  });

  r.post('/:id/execute', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const body = parse(executeSchema, req.body ?? {});
    const u = user(req);
    const { execution, created } = await runtime.createExecution({
      workflowId: wf.id,
      triggerType: 'MANUAL',
      idempotencyKey: `manual:${wf.id}:${body.requestId ?? randomUUID()}`,
      input: { variables: body.variables },
      userId: u.id,
    });
    await audit(app, {
      userId: u.id,
      action: 'workflow.execute',
      resourceType: 'workflow',
      resourceId: wf.id,
      metadata: { executionId: execution.id },
    });
    res.status(created ? 202 : 200).json({ execution });
  });

  r.post('/:id/duplicate', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const u = user(req);
    const copy = await app.prisma.workflow.create({
      data: {
        name: `${wf.name} (copy)`.slice(0, 120),
        description: wf.description,
        ownerId: u.id,
        nodes: json(wf.nodes),
        edges: json(wf.edges),
        settings: json(wf.settings),
      },
    });
    await audit(app, {
      userId: u.id,
      action: 'workflow.duplicate',
      resourceType: 'workflow',
      resourceId: copy.id,
      metadata: { from: wf.id },
    });
    res.status(201).json(copy);
  });

  r.get('/:id/export', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const safeName = wf.name.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60) || 'workflow';
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.workflow.json"`);
    res.json(exportWorkflow(wf));
  });

  r.get('/:id/versions', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const versions = await app.prisma.workflowVersion.findMany({
      where: { workflowId: wf.id },
      orderBy: { version: 'desc' },
      take: 50,
      select: { id: true, version: true, createdAt: true, _count: { select: { executions: true } } },
    });
    res.json({ items: versions, activeVersionId: wf.activeVersionId });
  });

  r.get('/:id/executions', async (req, res) => {
    const wf = await loadWorkflow(app, param(req, 'id'), ownerScope(req));
    const items = await app.prisma.execution.findMany({
      where: { workflowId: wf.id },
      orderBy: { createdAt: 'desc' },
      take: 25,
      select: {
        id: true,
        status: true,
        triggerType: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        duration: true,
        errorMessage: true,
        isDemo: true,
        estimatedCost: true,
      },
    });
    res.json({ items });
  });

  return r;
}

export function assertExists<T>(v: T | null | undefined, what: string): T {
  if (!v) throw new StudioError('not_found', `${what} not found`);
  return v;
}
