import { spawn } from 'node:child_process';
import { Router } from 'express';
import { Redis } from 'ioredis';
import { GLOBAL_CHANNEL, type GlobalEvent } from '@studio/shared';
import type { AppContext } from '../context.js';
import { requireRole } from '../http/auth.js';
import { openSse, ownerScope, user } from '../http/util.js';
import { ffmpegPath } from '../media/ffmpeg.js';
import { costAnalytics, dashboardSummary, executionTrend, safeTimeZone, videoAnalytics } from '../services/analytics.js';
import { getMode, getPricing } from '../services/system-config.js';

export function dashboardRouter(app: AppContext): Router {
  const r = Router();
  r.use(requireRole('VIEWER'));

  r.get('/dashboard/summary', async (req, res) => {
    const scope = ownerScope(req);
    const [summary, trend, recentExecutions, recentPublished, upcoming, workflows, credentials, mode, pricing] = await Promise.all([
      dashboardSummary(app, scope),
      executionTrend(app, scope, 14, safeTimeZone(req.query.tz)),
      app.prisma.execution.findMany({
        where: scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {},
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: {
          id: true,
          status: true,
          triggerType: true,
          createdAt: true,
          duration: true,
          estimatedCost: true,
          isDemo: true,
          errorMessage: true,
          workflow: { select: { id: true, name: true } },
        },
      }),
      app.prisma.youTubeUpload.findMany({
        where: { uploadStatus: 'UPLOADED', ...(scope.ownerId ? { generatedVideo: { workflow: { ownerId: scope.ownerId } } } : {}) },
        orderBy: { uploadedAt: 'desc' },
        take: 5,
        select: {
          id: true,
          youtubeVideoId: true,
          youtubeUrl: true,
          publicationStatus: true,
          isSimulated: true,
          uploadedAt: true,
          generatedVideo: { select: { id: true, title: true, thumbnailPath: true } },
        },
      }),
      app.prisma.workflowSchedule.findMany({
        where: { enabled: true, ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}) },
        orderBy: { nextRunAt: 'asc' },
        take: 5,
        include: { workflow: { select: { id: true, name: true } } },
      }),
      app.prisma.workflow.findMany({
        where: { ...scope, status: 'ACTIVE' },
        take: 10,
        select: { id: true, name: true, executions: { orderBy: { createdAt: 'desc' }, take: 10, select: { status: true } } },
      }),
      app.prisma.credential.findMany({
        where: { ownerId: user(req).id },
        select: { id: true, name: true, provider: true, lastTestOk: true, lastTestedAt: true },
      }),
      getMode(app),
      getPricing(app),
    ]);
    res.json({
      summary,
      trend,
      recentExecutions,
      recentPublished,
      upcoming: upcoming.map((s) => ({
        workflowId: s.workflowId,
        workflowName: s.workflow.name,
        nextRunAt: s.nextRunAt,
        description: s.description,
      })),
      workflowHealth: workflows.map((w) => {
        const finished = w.executions.filter((e) => e.status === 'SUCCESS' || e.status === 'FAILED');
        const ok = finished.filter((e) => e.status === 'SUCCESS').length;
        const rate = finished.length ? ok / finished.length : null;
        return {
          id: w.id,
          name: w.name,
          successRate: rate,
          recent: w.executions.map((e) => e.status),
          health: rate === null ? 'unknown' : rate >= 0.8 ? 'healthy' : rate >= 0.5 ? 'degraded' : 'failing',
        };
      }),
      integrations: credentials,
      demoMode: mode.demoMode,
      pricingVerifiedAt: pricing.lastVerifiedAt,
    });
  });

  r.get('/analytics/executions', async (req, res) =>
    res.json({ trend: await executionTrend(app, ownerScope(req), 30, safeTimeZone(req.query.tz)) }),
  );
  r.get('/analytics/costs', async (req, res) =>
    res.json({ ...(await costAnalytics(app, ownerScope(req))), pricing: await getPricing(app) }),
  );
  r.get('/analytics/videos', async (req, res) => res.json(await videoAnalytics(app, ownerScope(req))));

  /** Global SSE stream (dashboard, notifications, editor). Non-admins only see their workflows. */
  r.get('/events', async (req, res) => {
    const u = user(req);
    const owned = new Map<string, boolean>();
    const allowed = async (workflowId: string | undefined) => {
      if (u.role === 'ADMIN' || !workflowId) return true;
      if (!owned.has(workflowId)) {
        const wf = await app.prisma.workflow.findUnique({ where: { id: workflowId }, select: { ownerId: true } });
        owned.set(workflowId, wf?.ownerId === u.id);
      }
      return owned.get(workflowId)!;
    };
    const sse = openSse(req, res);
    const unsubscribe = app.events.subscribe(GLOBAL_CHANNEL, (event: GlobalEvent) => {
      const wfId = 'workflowId' in event ? event.workflowId : undefined;
      void allowed(wfId).then((ok) => ok && sse.send(event));
    });
    sse.onClose(unsubscribe);
  });

  return r;
}

function checkFfmpeg(): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath(), ['-version'], { windowsHide: true, shell: false });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', (e) => resolve({ ok: false, detail: e.message }));
    child.on('close', (code) => resolve({ ok: code === 0, detail: out.split('\n')[0]?.slice(0, 120) ?? '' }));
  });
}

/** Unauthenticated liveness + authenticated detail. */
export function healthRouter(app: AppContext): Router {
  const r = Router();
  r.get('/health', async (req, res) => {
    const started = Date.now();
    const checks: Record<string, { ok: boolean; detail?: string; latencyMs?: number }> = {};
    try {
      const t = Date.now();
      await app.prisma.$queryRaw`SELECT 1`;
      checks.database = { ok: true, latencyMs: Date.now() - t };
    } catch (err) {
      checks.database = { ok: false, detail: (err as Error).message.slice(0, 120) };
    }
    if (app.env.QUEUE_DRIVER === 'bullmq') {
      const redis = new Redis(app.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000, lazyConnect: true });
      try {
        const t = Date.now();
        await redis.connect();
        await redis.ping();
        const workers = await redis.keys('studio:worker:*');
        checks.redis = { ok: true, latencyMs: Date.now() - t };
        checks.workers = { ok: workers.length > 0, detail: `${workers.length} worker process(es) reporting` };
      } catch (err) {
        checks.redis = { ok: false, detail: (err as Error).message.slice(0, 120) };
        checks.workers = { ok: false, detail: 'unknown (Redis unavailable)' };
      } finally {
        redis.disconnect();
      }
    } else {
      checks.queue = { ok: true, detail: 'inline driver (single process, development only)' };
    }
    if (req.user) {
      checks.ffmpeg = await checkFfmpeg();
      try {
        await app.storage.putBuffer('healthchecks/probe.txt', Buffer.from('ok'), 'text/plain');
        checks.storage = { ok: true, detail: app.storage.name };
      } catch (err) {
        checks.storage = { ok: false, detail: (err as Error).message.slice(0, 120) };
      }
    }
    const ok = Object.values(checks).every((c) => c.ok || c === checks.workers);
    const mode = await getMode(app).catch(() => null);
    res.status(checks.database?.ok ? 200 : 503).json({
      status: ok ? 'ok' : 'degraded',
      checks,
      demoMode: mode?.demoMode ?? null,
      queueDriver: app.env.QUEUE_DRIVER,
      version: '0.1.0',
      uptimeSeconds: Math.round(process.uptime()),
      tookMs: Date.now() - started,
    });
  });
  return r;
}
