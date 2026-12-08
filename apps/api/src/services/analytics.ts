import { Prisma } from '@prisma/client';
import type { AppContext } from '../context.js';
import { startOfUtcDay, startOfUtcMonth } from './usage.js';

/**
 * Dashboard and analytics queries. Every figure comes from the database.
 * Records created in demo mode carry isDemo=true and are reported separately
 * so seeded/simulated data is never presented as production activity.
 */

type Scope = { ownerId?: string };

const wfFilter = (s: Scope) => (s.ownerId ? { workflow: { ownerId: s.ownerId } } : {});
const ownerSql = (s: Scope) => (s.ownerId ? Prisma.sql`AND w."ownerId" = ${s.ownerId}` : Prisma.empty);

/**
 * A video counts as "generated" once rendering has finished. Rows in GENERATING
 * (render in progress) and FAILED (run ended before the render completed) are
 * reported separately, so every count on the dashboard uses the same definition.
 */
const COMPLETED_VIDEO: Prisma.GeneratedVideoWhereInput = { status: { notIn: ['GENERATING', 'FAILED'] } };

/** Returns a valid IANA time zone, or UTC. Used to bucket trend days in the viewer's local time. */
export function safeTimeZone(tz: unknown): string {
  if (typeof tz !== 'string' || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(tz)) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

/** The last `days` calendar dates (YYYY-MM-DD) in `tz`, oldest first. */
export function lastLocalDates(days: number, tz: string, now = new Date()): string[] {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  return Array.from({ length: days }, (_, i) => new Date(Date.UTC(y, m - 1, d - (days - 1 - i))).toISOString().slice(0, 10));
}

export async function dashboardSummary(app: AppContext, scope: Scope) {
  const { prisma } = app;
  const wf = wfFilter(scope);
  const [
    totalVideos,
    demoVideos,
    generatingVideos,
    failedVideos,
    uploadsReal,
    uploadsSimulated,
    publicVideos,
    failedExecutions,
    successExecutions,
    activeWorkflows,
    runningExecutions,
    queuedExecutions,
    waitingApproval,
    nextSchedule,
    usageAgg,
    costAgg,
    costToday,
    costMonth,
    demoExecutions,
  ] = await Promise.all([
    prisma.generatedVideo.count({ where: { ...wf, ...COMPLETED_VIDEO } }),
    prisma.generatedVideo.count({ where: { ...wf, ...COMPLETED_VIDEO, isDemo: true } }),
    prisma.generatedVideo.count({ where: { ...wf, status: 'GENERATING' } }),
    prisma.generatedVideo.count({ where: { ...wf, status: 'FAILED' } }),
    prisma.youTubeUpload.count({
      where: {
        uploadStatus: 'UPLOADED',
        isSimulated: false,
        ...(scope.ownerId ? { generatedVideo: { workflow: { ownerId: scope.ownerId } } } : {}),
      },
    }),
    prisma.youTubeUpload.count({
      where: {
        uploadStatus: 'UPLOADED',
        isSimulated: true,
        ...(scope.ownerId ? { generatedVideo: { workflow: { ownerId: scope.ownerId } } } : {}),
      },
    }),
    prisma.youTubeUpload.count({
      where: {
        publicationStatus: 'PUBLIC',
        isSimulated: false,
        ...(scope.ownerId ? { generatedVideo: { workflow: { ownerId: scope.ownerId } } } : {}),
      },
    }),
    prisma.execution.count({ where: { ...wf, status: 'FAILED' } }),
    prisma.execution.count({ where: { ...wf, status: 'SUCCESS' } }),
    prisma.workflow.count({ where: { ...scope, status: 'ACTIVE' } }),
    prisma.execution.count({ where: { ...wf, status: { in: ['RUNNING', 'WAITING_FOR_PROVIDER'] } } }),
    prisma.execution.count({ where: { ...wf, status: 'QUEUED' } }),
    prisma.execution.count({ where: { ...wf, status: 'WAITING_FOR_APPROVAL' } }),
    prisma.workflowSchedule.findFirst({
      where: { enabled: true, nextRunAt: { not: null }, ...(scope.ownerId ? { workflow: { ownerId: scope.ownerId } } : {}) },
      orderBy: { nextRunAt: 'asc' },
      include: { workflow: { select: { id: true, name: true } } },
    }),
    prisma.apiUsage.aggregate({
      _sum: { requests: true, inputTokens: true, outputTokens: true, characters: true, generatedSeconds: true },
      where: { ...(scope.ownerId ? { execution: { workflow: { ownerId: scope.ownerId } } } : {}) },
    }),
    prisma.apiUsage.aggregate({
      _sum: { estimatedCost: true },
      where: { isDemo: false, ...(scope.ownerId ? { execution: { workflow: { ownerId: scope.ownerId } } } : {}) },
    }),
    prisma.apiUsage.aggregate({ _sum: { estimatedCost: true }, where: { isDemo: false, createdAt: { gte: startOfUtcDay() } } }),
    prisma.apiUsage.aggregate({ _sum: { estimatedCost: true }, where: { isDemo: false, createdAt: { gte: startOfUtcMonth() } } }),
    prisma.execution.count({ where: { ...wf, isDemo: true } }),
  ]);
  let pendingJobs = queuedExecutions;
  try {
    const { BullDispatcher } = await import('../queues/dispatcher.js');
    const dispatcher = app.dispatcher;
    if (dispatcher instanceof BullDispatcher) {
      const counts: Record<string, number>[] = await Promise.all(
        (['workflow', 'ai', 'video', 'render', 'upload'] as const).map((q) =>
          dispatcher.queue(q).getJobCounts('waiting', 'delayed', 'prioritized'),
        ),
      );
      pendingJobs = counts.reduce((n, c) => n + Object.values(c).reduce((a, b) => a + b, 0), 0);
    }
  } catch {
    /* queue counts are best effort */
  }
  const finished = successExecutions + failedExecutions;
  return {
    totalVideos,
    videos: { completed: totalVideos, demo: demoVideos, generating: generatingVideos, failed: failedVideos },
    successfulUploads: uploadsReal,
    simulatedUploads: uploadsSimulated,
    publicVideos,
    failedExecutions,
    successfulExecutions: successExecutions,
    activeWorkflows,
    runningExecutions,
    waitingApproval,
    pendingJobs,
    nextScheduled: nextSchedule
      ? {
          workflowId: nextSchedule.workflowId,
          workflowName: nextSchedule.workflow.name,
          at: nextSchedule.nextRunAt,
          description: nextSchedule.description,
        }
      : null,
    apiUsage: {
      requests: usageAgg._sum.requests ?? 0,
      inputTokens: usageAgg._sum.inputTokens ?? 0,
      outputTokens: usageAgg._sum.outputTokens ?? 0,
      ttsCharacters: usageAgg._sum.characters ?? 0,
      generatedVideoSeconds: usageAgg._sum.generatedSeconds ?? 0,
    },
    estimatedCost: {
      total: costAgg._sum.estimatedCost ?? 0,
      today: costToday._sum.estimatedCost ?? 0,
      month: costMonth._sum.estimatedCost ?? 0,
    },
    successRate: finished ? successExecutions / finished : null,
    demo: { executions: demoExecutions, videos: demoVideos },
  };
}

/**
 * Daily execution and video counts for the last `days` calendar days. Days are
 * bucketed in `timeZone` (the viewer's zone), so a run at 00:14 local time is
 * plotted on the same date the rest of the UI shows for it.
 */
export async function executionTrend(app: AppContext, scope: Scope, days = 14, timeZone = 'UTC') {
  const tz = safeTimeZone(timeZone);
  const dates = lastLocalDates(days, tz);
  // Generous lower bound (covers every zone offset); exact filtering happens on the local date.
  const since = new Date(startOfUtcDay().getTime() - (days + 1) * 86_400_000);
  const rows = await app.prisma.$queryRaw<{ day: string; status: string; n: number }[]>`
    SELECT to_char(e."createdAt" AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day, e.status::text AS status, count(*)::int AS n
    FROM "Execution" e JOIN "Workflow" w ON w.id = e."workflowId"
    WHERE e."createdAt" >= ${since} ${ownerSql(scope)}
    GROUP BY 1, 2 ORDER BY 1`;
  const videos = await app.prisma.$queryRaw<{ day: string; n: number; demo: number }[]>`
    SELECT to_char(v."createdAt" AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day, count(*)::int AS n, count(*) FILTER (WHERE v."isDemo")::int AS demo
    FROM "GeneratedVideo" v JOIN "Workflow" w ON w.id = v."workflowId"
    WHERE v."createdAt" >= ${since} AND v.status NOT IN ('GENERATING', 'FAILED') ${ownerSql(scope)}
    GROUP BY 1 ORDER BY 1`;
  const out: { date: string; success: number; failed: number; other: number; videos: number; demoVideos: number }[] = [];
  for (const d of dates) {
    const dayRows = rows.filter((r) => r.day === d);
    const v = videos.find((r) => r.day === d);
    out.push({
      date: d,
      success: dayRows.filter((r) => r.status === 'SUCCESS').reduce((n, r) => n + r.n, 0),
      failed: dayRows.filter((r) => r.status === 'FAILED').reduce((n, r) => n + r.n, 0),
      other: dayRows.filter((r) => r.status !== 'SUCCESS' && r.status !== 'FAILED').reduce((n, r) => n + r.n, 0),
      videos: v?.n ?? 0,
      demoVideos: v?.demo ?? 0,
    });
  }
  return out;
}

export async function costAnalytics(app: AppContext, scope: Scope) {
  const since = new Date(startOfUtcDay().getTime() - 29 * 86_400_000);
  const monthSince = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 11, 1));
  const exec = scope.ownerId
    ? Prisma.sql`AND (u."executionId" IS NULL OR EXISTS (SELECT 1 FROM "Execution" e JOIN "Workflow" w ON w.id = e."workflowId" WHERE e.id = u."executionId" AND w."ownerId" = ${scope.ownerId}))`
    : Prisma.empty;
  const [daily, monthly, byProvider, perExecution] = await Promise.all([
    app.prisma.$queryRaw<{ day: Date; cost: number; requests: number; tokens: number }[]>`
      SELECT date_trunc('day', u."createdAt" AT TIME ZONE 'UTC') AS day,
             COALESCE(sum(u."estimatedCost") FILTER (WHERE NOT u."isDemo"), 0)::float AS cost,
             COALESCE(sum(u.requests), 0)::int AS requests,
             COALESCE(sum(COALESCE(u."inputTokens", 0) + COALESCE(u."outputTokens", 0)), 0)::int AS tokens
      FROM "ApiUsage" u WHERE u."createdAt" >= ${since} ${exec} GROUP BY 1 ORDER BY 1`,
    app.prisma.$queryRaw<{ month: Date; cost: number; requests: number }[]>`
      SELECT date_trunc('month', u."createdAt" AT TIME ZONE 'UTC') AS month,
             COALESCE(sum(u."estimatedCost") FILTER (WHERE NOT u."isDemo"), 0)::float AS cost,
             COALESCE(sum(u.requests), 0)::int AS requests
      FROM "ApiUsage" u WHERE u."createdAt" >= ${monthSince} ${exec} GROUP BY 1 ORDER BY 1`,
    app.prisma.$queryRaw<{ provider: string; cost: number; requests: number; demo_requests: number }[]>`
      SELECT u.provider, COALESCE(sum(u."estimatedCost") FILTER (WHERE NOT u."isDemo"), 0)::float AS cost,
             COALESCE(sum(u.requests), 0)::int AS requests,
             COALESCE(sum(u.requests) FILTER (WHERE u."isDemo"), 0)::int AS demo_requests
      FROM "ApiUsage" u WHERE TRUE ${exec} GROUP BY 1 ORDER BY 2 DESC`,
    app.prisma.execution.findMany({
      where: { ...wfFilter(scope), estimatedCost: { gt: 0 } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        estimatedCost: true,
        createdAt: true,
        workflow: { select: { name: true } },
        video: { select: { id: true, title: true } },
      },
    }),
  ]);
  const days: { date: string; cost: number; requests: number; tokens: number }[] = [];
  for (let i = 0; i < 30; i++) {
    const d = new Date(since.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    const row = daily.find((r) => new Date(r.day).toISOString().slice(0, 10) === d);
    days.push({ date: d, cost: row?.cost ?? 0, requests: row?.requests ?? 0, tokens: row?.tokens ?? 0 });
  }
  return {
    daily: days,
    monthly: monthly.map((m) => ({ month: new Date(m.month).toISOString().slice(0, 7), cost: m.cost, requests: m.requests })),
    byProvider: byProvider.map((p) => ({ provider: p.provider, cost: p.cost, requests: p.requests, demoRequests: p.demo_requests })),
    perExecution,
  };
}

export async function videoAnalytics(app: AppContext, scope: Scope) {
  const wf = wfFilter(scope);
  const [byStatus, uploads, avg] = await Promise.all([
    app.prisma.generatedVideo.groupBy({ by: ['status'], where: wf, _count: { _all: true } }),
    app.prisma.youTubeUpload.groupBy({
      by: ['publicationStatus', 'isSimulated'],
      where: scope.ownerId ? { generatedVideo: { workflow: { ownerId: scope.ownerId } } } : {},
      _count: { _all: true },
    }),
    app.prisma.generatedVideo.aggregate({
      where: { ...wf, status: { notIn: ['GENERATING', 'FAILED'] } },
      _avg: { duration: true, estimatedCost: true, fileSize: true },
    }),
  ]);
  return {
    byStatus: byStatus.map((s) => ({ status: s.status, count: s._count._all })),
    publications: uploads.map((u) => ({ publicationStatus: u.publicationStatus, simulated: u.isSimulated, count: u._count._all })),
    averages: {
      durationSeconds: avg._avg.duration ?? 0,
      estimatedCost: avg._avg.estimatedCost ?? 0,
      fileSizeBytes: avg._avg.fileSize ?? 0,
    },
  };
}
