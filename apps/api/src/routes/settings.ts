import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { ROLES, StudioError, budgetSchema, paginationQuerySchema, pricingSchema } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { ExecutionRuntime } from '../engine/runtime.js';
import { requireRole } from '../http/auth.js';
import { ownerScope, paginated, param, parse, user } from '../http/util.js';
import { safeEqual } from '../security/crypto.js';
import { hashPassword, passwordPolicyError } from '../security/password.js';
import { audit } from '../services/audit.js';
import {
  getBudget,
  getMode,
  getPricing,
  getProviderPolicy,
  modeSchema,
  providerPolicySchema,
  setBudget,
  setMode,
  setPricing,
  setProviderPolicy,
} from '../services/system-config.js';

const brandSchema = z.object({
  brandName: z.string().trim().max(120).default(''),
  website: z
    .string()
    .trim()
    .max(300)
    .refine((v) => v === '' || /^https?:\/\//.test(v), 'Website must start with http:// or https://')
    .default(''),
  logoAssetId: z.string().max(64).nullable().default(null),
  tone: z.string().trim().max(120).default(''),
  audience: z.string().trim().max(300).default(''),
  callToAction: z.string().trim().max(300).default(''),
  primaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#FF6D5A'),
});

export function settingsRouter(app: AppContext): Router {
  const r = Router();

  r.get('/settings', requireRole('VIEWER'), async (req, res) => {
    const [mode, pricing, budget, providerPolicy, brand] = await Promise.all([
      getMode(app),
      getPricing(app),
      getBudget(app),
      getProviderPolicy(app),
      app.prisma.brandSettings.findUnique({ where: { ownerId: user(req).id } }),
    ]);
    res.json({
      mode,
      pricing,
      budget,
      providerPolicy,
      brand: brand ?? brandSchema.parse({}),
      environment: {
        nodeEnv: app.env.NODE_ENV,
        queueDriver: app.env.QUEUE_DRIVER,
        storage: app.env.STORAGE_PROVIDER,
        defaultTimezone: app.env.DEFAULT_TIMEZONE,
      },
    });
  });

  /** Switching to real mode requires ADMIN; real integrations never fall back to simulated success. */
  r.put('/settings/mode', requireRole('ADMIN'), async (req, res) => {
    const body = parse(modeSchema, req.body);
    const before = await getMode(app);
    const mode = await setMode(app, body, user(req).id);
    await audit(app, {
      userId: user(req).id,
      action: 'settings.mode',
      resourceType: 'system',
      metadata: { from: before.demoMode ? 'demo' : 'real', to: mode.demoMode ? 'demo' : 'real' },
    });
    res.json(mode);
  });

  r.put('/settings/pricing', requireRole('ADMIN'), async (req, res) => {
    const pricing = await setPricing(app, parse(pricingSchema, req.body), user(req).id);
    await audit(app, { userId: user(req).id, action: 'settings.pricing', resourceType: 'system', metadata: pricing });
    res.json(pricing);
  });

  r.put('/settings/budget', requireRole('ADMIN'), async (req, res) => {
    const budget = await setBudget(app, parse(budgetSchema, req.body), user(req).id);
    await audit(app, { userId: user(req).id, action: 'settings.budget', resourceType: 'system', metadata: budget });
    res.json(budget);
  });

  r.put('/settings/provider-policy', requireRole('ADMIN'), async (req, res) => {
    const before = await getProviderPolicy(app);
    const policy = await setProviderPolicy(app, parse(providerPolicySchema, req.body), user(req).id);
    await audit(app, {
      userId: user(req).id,
      action: 'settings.provider_policy',
      resourceType: 'system',
      metadata: { pixabayAutomatedUse: { from: before.pixabayAutomatedUse, to: policy.pixabayAutomatedUse } },
    });
    res.json(policy);
  });

  r.put('/settings/brand', requireRole('EDITOR'), async (req, res) => {
    const body = parse(brandSchema, req.body);
    const u = user(req);
    if (body.logoAssetId) {
      const logo = await app.prisma.mediaAsset.findFirst({ where: { id: body.logoAssetId, ownerId: u.id, kind: 'IMAGE' } });
      if (!logo) throw new StudioError('validation', 'Logo image not found');
    }
    const brand = await app.prisma.brandSettings.upsert({ where: { ownerId: u.id }, create: { ownerId: u.id, ...body }, update: body });
    await audit(app, { userId: u.id, action: 'settings.brand', resourceType: 'brand', resourceId: brand.id });
    res.json(brand);
  });

  // ---- users (admin)
  r.get('/users', requireRole('ADMIN'), async (_req, res) => {
    const items = await app.prisma.user.findMany({
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, email: true, role: true, createdAt: true },
    });
    res.json({ items });
  });

  r.post('/users', requireRole('ADMIN'), async (req, res) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(100),
        email: z.string().trim().toLowerCase().email(),
        password: z.string().min(1).max(256),
        role: z.enum(ROLES),
      }),
      req.body,
    );
    const policy = passwordPolicyError(body.password);
    if (policy) throw new StudioError('validation', policy);
    const created = await app.prisma.user.create({
      data: { name: body.name, email: body.email, role: body.role, passwordHash: await hashPassword(body.password) },
      select: { id: true, name: true, email: true, role: true, createdAt: true },
    });
    await audit(app, {
      userId: user(req).id,
      action: 'user.create',
      resourceType: 'user',
      resourceId: created.id,
      metadata: { role: body.role },
    });
    res.status(201).json(created);
  });

  r.patch('/users/:id', requireRole('ADMIN'), async (req, res) => {
    const id = param(req, 'id');
    const body = parse(z.object({ role: z.enum(ROLES) }), req.body);
    if (id === user(req).id && body.role !== 'ADMIN') throw new StudioError('validation', 'You cannot remove your own admin role');
    const updated = await app.prisma.user.update({
      where: { id },
      data: { role: body.role },
      select: { id: true, name: true, email: true, role: true },
    });
    await app.prisma.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(app, { userId: user(req).id, action: 'user.role', resourceType: 'user', resourceId: id, metadata: { role: body.role } });
    res.json(updated);
  });

  r.delete('/users/:id', requireRole('ADMIN'), async (req, res) => {
    const id = param(req, 'id');
    if (id === user(req).id) throw new StudioError('validation', 'You cannot delete your own account');
    await app.prisma.user.delete({ where: { id } });
    await audit(app, { userId: user(req).id, action: 'user.delete', resourceType: 'user', resourceId: id });
    res.status(204).end();
  });

  // ---- notifications
  r.get('/notifications', requireRole('VIEWER'), async (req, res) => {
    const u = user(req);
    const where = { OR: [{ userId: u.id }, { userId: null }] };
    const [items, unread] = await Promise.all([
      app.prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, take: 30 }),
      app.prisma.notification.count({ where: { ...where, readAt: null } }),
    ]);
    res.json({ items, unread });
  });

  r.post('/notifications/read-all', requireRole('VIEWER'), async (req, res) => {
    const u = user(req);
    await app.prisma.notification.updateMany({
      where: { OR: [{ userId: u.id }, { userId: null }], readAt: null },
      data: { readAt: new Date() },
    });
    res.status(204).end();
  });

  // ---- audit log
  r.get('/audit-logs', requireRole('ADMIN'), async (req, res) => {
    const q = parse(paginationQuerySchema.extend({ action: z.string().max(60).optional() }), req.query);
    const where = q.action ? { action: { startsWith: q.action } } : {};
    const [items, total] = await Promise.all([
      app.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: { user: { select: { email: true, name: true } } },
      }),
      app.prisma.auditLog.count({ where }),
    ]);
    res.json(paginated(items, total, q.page, q.pageSize));
  });

  // ---- global search
  r.get('/search', requireRole('VIEWER'), async (req, res) => {
    const q = parse(z.object({ q: z.string().trim().min(1).max(100) }), req.query).q;
    const scope = ownerScope(req);
    const contains = { contains: q, mode: 'insensitive' as const };
    const [workflows, prompts, videos, executions] = await Promise.all([
      app.prisma.workflow.findMany({
        where: { ...scope, status: { not: 'ARCHIVED' }, name: contains },
        take: 5,
        select: { id: true, name: true, status: true },
      }),
      app.prisma.promptTemplate.findMany({
        where: { ...scope, name: contains },
        take: 5,
        select: { id: true, name: true, category: true },
      }),
      app.prisma.generatedVideo.findMany({
        where: { ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}), title: contains },
        take: 5,
        select: { id: true, title: true, status: true },
      }),
      /^c[a-z0-9]{20,}$/i.test(q)
        ? app.prisma.execution.findMany({
            where: { id: q, ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}) },
            take: 1,
            select: { id: true, status: true },
          })
        : Promise.resolve([]),
    ]);
    res.json({ workflows, prompts, videos, executions });
  });

  return r;
}

/** Webhook trigger endpoint (token authenticated, no session/CSRF). */
export function webhooksRouter(app: AppContext, runtime: ExecutionRuntime): Router {
  const r = Router();
  r.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false }));
  r.post('/:workflowId/:nodeId', async (req, res) => {
    const workflowId = param(req, 'workflowId');
    const nodeId = param(req, 'nodeId');
    const token = req.get('x-studio-webhook-token') ?? '';
    const wf = await app.prisma.workflow.findUnique({ where: { id: workflowId }, include: { activeVersion: true } });
    const nodes = (wf?.activeVersion?.nodes ?? []) as {
      id: string;
      type: string;
      data: { config?: { token?: string }; disabled?: boolean };
    }[];
    const node = nodes.find((n) => n.id === nodeId && n.type === 'trigger.webhook' && !n.data.disabled);
    const expected = node?.data.config?.token ?? '';
    // Same response for every failure so the endpoint does not reveal which workflows exist.
    if (!wf || wf.status !== 'ACTIVE' || !node || expected.length < 16 || !safeEqual(token, expected)) {
      throw new StudioError('not_found', 'Webhook not found');
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const variables: Record<string, string> = {};
    for (const [k, v] of Object.entries(body).slice(0, 50)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) variables[k] = String(v).slice(0, 2000);
    }
    const idem = (req.get('idempotency-key') ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 100) || randomUUID();
    const { execution, created } = await runtime.createExecution({
      workflowId,
      triggerType: 'WEBHOOK',
      triggerNodeId: nodeId,
      idempotencyKey: `webhook:${workflowId}:${idem}`,
      versionId: wf.activeVersionId!,
      input: { variables, webhook: { receivedAt: new Date().toISOString() } },
    });
    res.status(created ? 202 : 200).json({ executionId: execution.id, status: execution.status });
  });
  return r;
}
