import { Router } from 'express';
import { StudioError, extractVariables, paginationQuerySchema, resolveTemplate } from '@studio/shared';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { readOrWrite } from '../http/auth.js';
import { ownerScope, paginated, param, parse, user } from '../http/util.js';
import { json } from '../lib/prisma.js';
import { audit } from '../services/audit.js';
import { chooseTopic, formatDate } from '../services/prompts.js';

const topicInput = z.object({
  id: z.string().max(64).optional(),
  topic: z.string().trim().min(1).max(300),
  status: z.enum(['ACTIVE', 'DISABLED']).default('ACTIVE'),
});

const promptSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).nullable().optional(),
  content: z.string().min(1).max(10_000),
  variables: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(2000)).default({}),
  category: z.string().trim().min(1).max(60).default('general'),
  topics: z.array(topicInput).max(500).default([]),
});

const listQuery = paginationQuerySchema.extend({ search: z.string().max(100).optional(), category: z.string().max(60).optional() });

export function promptsRouter(app: AppContext): Router {
  const r = Router();
  r.use(readOrWrite);

  const load = async (id: string, scope: { ownerId?: string }) => {
    const p = await app.prisma.promptTemplate.findFirst({ where: { id, ...scope }, include: { topics: { orderBy: { position: 'asc' } } } });
    if (!p) throw new StudioError('not_found', 'Prompt template not found');
    return p;
  };

  r.get('/', async (req, res) => {
    const q = parse(listQuery, req.query);
    const where = {
      ...ownerScope(req),
      ...(q.category ? { category: q.category } : {}),
      ...(q.search
        ? {
            OR: [
              { name: { contains: q.search, mode: 'insensitive' as const } },
              { content: { contains: q.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const [items, total, categories] = await Promise.all([
      app.prisma.promptTemplate.findMany({
        where,
        orderBy: { updatedAt: q.order },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: { _count: { select: { topics: true } } },
      }),
      app.prisma.promptTemplate.count({ where }),
      app.prisma.promptTemplate.findMany({ where: ownerScope(req), distinct: ['category'], select: { category: true } }),
    ]);
    res.json({ ...paginated(items, total, q.page, q.pageSize), categories: categories.map((c) => c.category) });
  });

  r.post('/', async (req, res) => {
    const body = parse(promptSchema, req.body);
    const u = user(req);
    const created = await app.prisma.$transaction(async (tx) => {
      const p = await tx.promptTemplate.create({
        data: {
          ownerId: u.id,
          name: body.name,
          description: body.description ?? null,
          content: body.content,
          variables: json(body.variables),
          category: body.category,
        },
      });
      if (body.topics.length) {
        await tx.topic.createMany({
          data: body.topics.map((t, i) => ({ promptTemplateId: p.id, topic: t.topic, status: t.status, position: i })),
          skipDuplicates: true,
        });
      }
      await tx.promptTemplateVersion.create({
        data: { promptTemplateId: p.id, version: 1, name: p.name, content: p.content, variables: json(body.variables) },
      });
      return p;
    });
    await audit(app, { userId: u.id, action: 'prompt.create', resourceType: 'prompt', resourceId: created.id });
    res.status(201).json(await load(created.id, {}));
  });

  r.get('/:id', async (req, res) => {
    const p = await load(param(req, 'id'), ownerScope(req));
    const versions = await app.prisma.promptTemplateVersion.findMany({
      where: { promptTemplateId: p.id },
      orderBy: { version: 'desc' },
      take: 30,
    });
    res.json({ ...p, versions, detectedVariables: extractVariables(p.content) });
  });

  r.put('/:id', async (req, res) => {
    const existing = await load(param(req, 'id'), ownerScope(req));
    const body = parse(promptSchema, req.body);
    const contentChanged =
      body.content !== existing.content ||
      JSON.stringify(body.variables) !== JSON.stringify(existing.variables) ||
      body.name !== existing.name;
    await app.prisma.$transaction(async (tx) => {
      const version = contentChanged ? existing.version + 1 : existing.version;
      await tx.promptTemplate.update({
        where: { id: existing.id },
        data: {
          name: body.name,
          description: body.description ?? null,
          content: body.content,
          variables: json(body.variables),
          category: body.category,
          version,
        },
      });
      if (contentChanged) {
        await tx.promptTemplateVersion.create({
          data: { promptTemplateId: existing.id, version, name: body.name, content: body.content, variables: json(body.variables) },
        });
      }
      // Sync topics, preserving usage history for topics that still exist.
      const keep = new Map(body.topics.map((t, i) => [t.topic, { ...t, position: i }]));
      await tx.topic.deleteMany({ where: { promptTemplateId: existing.id, topic: { notIn: [...keep.keys()] } } });
      for (const t of keep.values()) {
        await tx.topic.upsert({
          where: { promptTemplateId_topic: { promptTemplateId: existing.id, topic: t.topic } },
          create: { promptTemplateId: existing.id, topic: t.topic, status: t.status, position: t.position },
          update: { status: t.status, position: t.position },
        });
      }
    });
    await audit(app, { userId: user(req).id, action: 'prompt.update', resourceType: 'prompt', resourceId: existing.id });
    res.json(await load(existing.id, {}));
  });

  r.delete('/:id', async (req, res) => {
    const p = await load(param(req, 'id'), ownerScope(req));
    await app.prisma.promptTemplate.delete({ where: { id: p.id } });
    await audit(app, { userId: user(req).id, action: 'prompt.delete', resourceType: 'prompt', resourceId: p.id });
    res.status(204).end();
  });

  r.post('/:id/duplicate', async (req, res) => {
    const p = await load(param(req, 'id'), ownerScope(req));
    const u = user(req);
    let name = `${p.name} (copy)`;
    for (let i = 2; await app.prisma.promptTemplate.findFirst({ where: { ownerId: u.id, name } }); i++) name = `${p.name} (copy ${i})`;
    const copy = await app.prisma.promptTemplate.create({
      data: {
        ownerId: u.id,
        name: name.slice(0, 120),
        description: p.description,
        content: p.content,
        variables: json(p.variables),
        category: p.category,
        topics: { createMany: { data: p.topics.map((t) => ({ topic: t.topic, status: t.status, position: t.position })) } },
        versions: { create: { version: 1, name, content: p.content, variables: json(p.variables) } },
      },
    });
    res.status(201).json(copy);
  });

  /** Resolve the template with sample/override variables without consuming a topic. */
  r.post('/:id/preview', async (req, res) => {
    const p = await load(param(req, 'id'), ownerScope(req));
    const body = parse(
      z.object({
        variables: z.record(z.string(), z.string().max(2000)).default({}),
        rotation: z.enum(['sequential', 'random']).default('sequential'),
      }),
      req.body ?? {},
    );
    const brand = await app.prisma.brandSettings.findUnique({ where: { ownerId: p.ownerId } });
    const next = chooseTopic(p.topics, body.rotation);
    const vars: Record<string, string> = {
      brand_name: brand?.brandName ?? '',
      target_audience: brand?.audience ?? '',
      call_to_action: brand?.callToAction ?? '',
      tone: brand?.tone ?? '',
      website: brand?.website ?? '',
      language: 'en-US',
      video_duration: '60',
      video_format: '16:9',
      date: formatDate(app.env.DEFAULT_TIMEZONE),
      ...(p.variables as Record<string, string>),
      topic: next?.topic ?? (p.variables as Record<string, string>).topic ?? '',
      ...body.variables,
    };
    const resolved = resolveTemplate(p.content, vars);
    res.json({ text: resolved.text, missing: resolved.missing, nextTopic: next?.topic ?? null, variables: vars });
  });

  return r;
}
