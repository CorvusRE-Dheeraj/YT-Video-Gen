import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clapperboard,
  Coins,
  Cpu,
  ExternalLink,
  Layers,
  PlayCircle,
  Plus,
  ShieldCheck,
  Youtube,
} from 'lucide-react';
import { Link } from 'react-router';
import { BarSeriesChart, ChartCard, StatTile, shortDate } from '../components/charts';
import { ExecutionStatusBadge, PublicationBadge } from '../components/status';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorBlock, LoadingBlock, PageHeader } from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { api } from '../lib/api';
import { cn, formatCost, formatDateTime, formatDuration, formatNumber, formatPercent, localTimeZone, relativeTime } from '../lib/format';
import type { DashboardResponse } from '../lib/types';
import { usePageTitle } from '../stores/header';
import { apiUrl } from '../lib/config';

export default function Overview() {
  usePageTitle('Overview');
  const canEdit = useCan('EDITOR');
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['dashboard'],
    // Daily buckets use the viewer's time zone so chart dates match the dates shown in lists.
    queryFn: () => api.get<DashboardResponse>('/dashboard/summary', { tz: localTimeZone() }),
    refetchInterval: 30_000,
  });

  if (isLoading) return <LoadingBlock />;
  if (error || !data) return <ErrorBlock error={error} onRetry={() => void refetch()} />;
  const s = data.summary;
  const v = s.videos ?? { completed: s.totalVideos, demo: s.demo.videos, generating: 0, failed: 0 };
  const videoHint = [
    v.demo ? `${formatNumber(v.demo)} demo` : null,
    v.generating ? `${formatNumber(v.generating)} rendering now` : null,
    v.failed ? `${formatNumber(v.failed)} failed render${v.failed === 1 ? '' : 's'} not counted` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const videos14d = data.trend.reduce((n, d) => n + d.videos, 0);
  const executions14d = data.trend.reduce((n, d) => n + d.success + d.failed + d.other, 0);

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-5 sm:px-6 lg:px-8 lg:py-7">
      <PageHeader
        title="Overview"
        description="Automation activity, publishing results and system health."
        actions={
          canEdit ? (
            <Link to="/workflows?new=1">
              <Button variant="primary">
                <Plus className="h-4 w-4" /> New workflow
              </Button>
            </Link>
          ) : null
        }
      />

      {data.demoMode ? (
        <div className="mb-6 flex items-start gap-3 rounded-xl border border-waiting/30 bg-waiting/10 px-4 py-3.5 text-sm">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-waiting" aria-hidden />
          <div>
            <p className="font-medium text-fg">Demo mode is on</p>
            <p className="text-muted">
              Gemini, video, voice and YouTube calls are simulated offline. Rendering with FFmpeg is real. Simulated uploads are labelled
              and never presented as published videos.
              {s.demo.executions ? ` ${s.demo.executions} demo execution(s) recorded.` : ''}
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 min-[480px]:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
        <StatTile
          label="Videos generated"
          value={formatNumber(v.completed)}
          icon={<Clapperboard className="h-4 w-4" />}
          hint={videoHint || 'Completed renders'}
          to="/videos"
        />
        <StatTile
          label="Uploaded to YouTube"
          value={formatNumber(s.successfulUploads)}
          icon={<Youtube className="h-4 w-4" />}
          hint={s.simulatedUploads ? `+ ${s.simulatedUploads} simulated (not on YouTube)` : `${s.publicVideos} public`}
          to="/published"
        />
        <StatTile
          label="Success rate"
          value={formatPercent(s.successRate)}
          icon={<CheckCircle2 className="h-4 w-4" />}
          hint={`${s.successfulExecutions} ok · ${s.failedExecutions} failed`}
        />
        <StatTile
          label="Failed executions"
          value={formatNumber(s.failedExecutions)}
          tone={s.failedExecutions ? 'danger' : 'default'}
          icon={<AlertTriangle className="h-4 w-4" />}
          to="/executions?status=FAILED"
        />
        <StatTile
          label="Active workflows"
          value={formatNumber(s.activeWorkflows)}
          icon={<Layers className="h-4 w-4" />}
          hint={`${s.runningExecutions} running · ${s.pendingJobs} queued`}
          to="/workflows"
        />
        <StatTile
          label="Estimated cost (month)"
          value={formatCost(s.estimatedCost.month)}
          icon={<Coins className="h-4 w-4" />}
          hint={data.pricingVerifiedAt ? `Today ${formatCost(s.estimatedCost.today)}` : 'Pricing not configured'}
          to="/analytics"
        />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-3">
        <div className="min-w-0 space-y-6 xl:col-span-2">
          <ChartCard
            title="Executions, last 14 days"
            description={`${formatNumber(executions14d)} executions by outcome, per day in your local time`}
            data={data.trend}
            columns={[
              { key: 'date', label: 'Date' },
              { key: 'success', label: 'Succeeded' },
              { key: 'other', label: 'Other' },
              { key: 'failed', label: 'Failed' },
            ]}
          >
            <BarSeriesChart
              data={data.trend}
              xKey="date"
              xFormat={shortDate}
              stacked
              series={[
                { key: 'success', label: 'Succeeded', color: 'var(--chart-ok)' },
                { key: 'other', label: 'Skipped / cancelled / running', color: 'var(--chart-blue)' },
                { key: 'failed', label: 'Failed', color: 'var(--chart-fail)' },
              ]}
            />
          </ChartCard>
          <ChartCard
            title="Videos generated per day"
            description={`${formatNumber(videos14d)} completed renders in the last 14 days (same definition as the tile above)`}
            data={data.trend}
            columns={[
              { key: 'date', label: 'Date' },
              { key: 'videos', label: 'Videos' },
              { key: 'demoVideos', label: 'Of which demo' },
            ]}
          >
            <BarSeriesChart
              data={data.trend.map((d) => ({ ...d, real: d.videos - d.demoVideos }))}
              xKey="date"
              xFormat={shortDate}
              stacked
              height={180}
              series={[
                { key: 'real', label: 'Real', color: 'var(--chart-blue)' },
                { key: 'demoVideos', label: 'Demo', color: 'var(--chart-orange)' },
              ]}
            />
          </ChartCard>

          <Card>
            <CardHeader
              title="Recent executions"
              actions={
                <Link to="/executions" className="text-xs text-muted hover:text-fg">
                  View all
                </Link>
              }
            />
            {data.recentExecutions.length === 0 ? (
              <EmptyState
                icon={<PlayCircle className="h-5 w-5" />}
                title="No executions yet"
                description="Open a workflow and click Execute to run it."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="sr-only">
                    <tr>
                      <th>Workflow</th>
                      <th>Status</th>
                      <th>Trigger</th>
                      <th>Duration</th>
                      <th>Started</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recentExecutions.map((e) => (
                      <tr key={e.id} className="border-t border-line first:border-0 hover:bg-surface-2/50">
                        <td className="max-w-0 px-4 py-3 sm:px-5">
                          <Link to={`/executions/${e.id}`} className="block truncate font-medium hover:text-accent">
                            {e.workflow.name}
                          </Link>
                          {e.errorMessage ? <p className="truncate text-xs text-danger">{e.errorMessage}</p> : null}
                        </td>
                        <td className="px-2 py-3">
                          <ExecutionStatusBadge status={e.status} />
                        </td>
                        <td className="hidden px-2 py-3 text-xs text-muted md:table-cell">{e.triggerType.toLowerCase()}</td>
                        <td className="hidden px-2 py-3 text-xs tabular-nums text-muted sm:table-cell">{formatDuration(e.duration)}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-muted sm:px-5">
                          {e.isDemo ? (
                            <Badge tone="waiting" className="mr-2">
                              demo
                            </Badge>
                          ) : null}
                          {relativeTime(e.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>

        <div className="min-w-0 space-y-6">
          <Card>
            <CardHeader title="Upcoming scheduled runs" />
            <div className="divide-y divide-line">
              {data.upcoming.length === 0 ? (
                <p className="px-4 py-6 text-center text-sm text-muted">
                  No active schedules. Activate a workflow with a Schedule Trigger.
                </p>
              ) : null}
              {data.upcoming.map((u) => (
                <Link
                  key={u.workflowId}
                  to={`/workflows/${u.workflowId}`}
                  className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-2/50"
                >
                  <CalendarClock className="h-4 w-4 shrink-0 text-accent" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{u.workflowName}</p>
                    <p className="truncate text-xs text-muted">{u.description}</p>
                  </div>
                  <span className="text-xs text-muted" title={formatDateTime(u.nextRunAt)}>
                    {relativeTime(u.nextRunAt)}
                  </span>
                </Link>
              ))}
            </div>
          </Card>

          <Card>
            <CardHeader title="Workflow health" description="Based on the last 10 runs" />
            <div className="divide-y divide-line">
              {data.workflowHealth.length === 0 ? <p className="px-4 py-6 text-center text-sm text-muted">No active workflows</p> : null}
              {data.workflowHealth.map((w) => (
                <Link key={w.id} to={`/workflows/${w.id}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-2/50">
                  <span className="min-w-0 flex-1 truncate text-sm">{w.name}</span>
                  <span className="flex gap-0.5" aria-label={`Recent results: ${w.recent.join(', ')}`}>
                    {w.recent
                      .slice(0, 10)
                      .reverse()
                      .map((st, i) => (
                        <span
                          key={i}
                          className={cn(
                            'h-3 w-1.5 rounded-sm',
                            st === 'SUCCESS' ? 'bg-success' : st === 'FAILED' ? 'bg-danger' : 'bg-surface-3',
                          )}
                        />
                      ))}
                  </span>
                  <Badge
                    tone={
                      w.health === 'healthy'
                        ? 'success'
                        : w.health === 'degraded'
                          ? 'warning'
                          : w.health === 'failing'
                            ? 'danger'
                            : 'neutral'
                    }
                  >
                    {w.health}
                  </Badge>
                </Link>
              ))}
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Recently published"
              actions={
                <Link to="/published" className="text-xs text-muted hover:text-fg">
                  View all
                </Link>
              }
            />
            <div className="divide-y divide-line">
              {data.recentPublished.length === 0 ? <p className="px-4 py-6 text-center text-sm text-muted">Nothing uploaded yet</p> : null}
              {data.recentPublished.map((p) => (
                <div key={p.id} className="flex items-center gap-3 px-4 py-2.5">
                  <img
                    src={apiUrl(`/api/videos/${p.generatedVideo.id}/thumbnail`)}
                    alt=""
                    className="h-9 w-16 shrink-0 rounded object-cover bg-surface-2"
                    loading="lazy"
                  />
                  <div className="min-w-0 flex-1">
                    <Link to={`/videos/${p.generatedVideo.id}`} className="block truncate text-sm hover:text-accent">
                      {p.generatedVideo.title}
                    </Link>
                    <PublicationBadge
                      upload={{ uploadStatus: 'UPLOADED', publicationStatus: p.publicationStatus, isSimulated: p.isSimulated }}
                    />
                  </div>
                  {p.youtubeUrl && !p.isSimulated ? (
                    <a
                      href={p.youtubeUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="text-muted hover:text-fg"
                      aria-label="Open on YouTube"
                    >
                      <ExternalLink className="h-4 w-4" />
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
          </Card>

          <Card>
            <CardHeader title="API usage" description="All recorded provider requests" actions={<Cpu className="h-4 w-4 text-faint" />} />
            <dl className="grid grid-cols-2 gap-px bg-line text-sm">
              {[
                ['Requests', formatNumber(s.apiUsage.requests)],
                ['Tokens in / out', `${formatNumber(s.apiUsage.inputTokens)} / ${formatNumber(s.apiUsage.outputTokens)}`],
                ['TTS characters', formatNumber(s.apiUsage.ttsCharacters)],
                ['Generated video', `${Math.round(s.apiUsage.generatedVideoSeconds)} s`],
              ].map(([k, v]) => (
                <div key={k} className="bg-surface px-4 py-3">
                  <dt className="text-xs text-muted">{k}</dt>
                  <dd className="mt-0.5 font-medium tabular-nums">{v}</dd>
                </div>
              ))}
            </dl>
            {!data.pricingVerifiedAt ? (
              <p className="border-t border-line px-4 py-2 text-xs text-warning">
                Cost estimates are 0 until an admin enters verified pricing in Settings.
              </p>
            ) : null}
          </Card>

          <Card>
            <CardHeader
              title="Integrations"
              actions={
                <Link to="/integrations" className="text-xs text-muted hover:text-fg">
                  Manage
                </Link>
              }
            />
            <div className="divide-y divide-line">
              {data.integrations.length === 0 ? (
                <p className="px-4 py-6 text-center text-sm text-muted">No credentials yet. Demo mode works without any.</p>
              ) : null}
              {data.integrations.map((c) => (
                <div key={c.id} className="flex items-center justify-between px-4 py-2 text-sm">
                  <span className="truncate">{c.name}</span>
                  <Badge tone={c.lastTestOk === true ? 'success' : c.lastTestOk === false ? 'danger' : 'neutral'} dot>
                    {c.lastTestOk === true ? 'Connected' : c.lastTestOk === false ? 'Error' : 'Untested'}
                  </Badge>
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
