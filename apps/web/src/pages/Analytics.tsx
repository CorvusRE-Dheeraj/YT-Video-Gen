import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { BarSeriesChart, ChartCard, StatTile, shortDate } from '../components/charts';
import { Card, CardHeader, ErrorBlock, LoadingBlock, PageHeader } from '../components/ui/primitives';
import { api } from '../lib/api';
import { formatBytes, formatCost, formatDateTime, formatNumber, formatSeconds, localTimeZone, titleCase } from '../lib/format';
import type { Pricing } from '../lib/types';
import { usePageTitle } from '../stores/header';

interface CostResponse {
  daily: { date: string; cost: number; requests: number; tokens: number }[];
  monthly: { month: string; cost: number; requests: number }[];
  byProvider: { provider: string; cost: number; requests: number; demoRequests: number }[];
  perExecution: {
    id: string;
    estimatedCost: number;
    createdAt: string;
    workflow: { name: string };
    video: { id: string; title: string } | null;
  }[];
  pricing: Pricing;
}
interface TrendResponse {
  trend: { date: string; success: number; failed: number; other: number; videos: number; demoVideos: number }[];
}
interface VideoResponse {
  byStatus: { status: string; count: number }[];
  publications: { publicationStatus: string; simulated: boolean; count: number }[];
  averages: { durationSeconds: number; estimatedCost: number; fileSizeBytes: number };
}

export default function Analytics() {
  usePageTitle('Analytics');
  const costs = useQuery({ queryKey: ['analytics', 'costs'], queryFn: () => api.get<CostResponse>('/analytics/costs') });
  const trend = useQuery({
    queryKey: ['analytics', 'executions'],
    queryFn: () => api.get<TrendResponse>('/analytics/executions', { tz: localTimeZone() }),
  });
  const videos = useQuery({ queryKey: ['analytics', 'videos'], queryFn: () => api.get<VideoResponse>('/analytics/videos') });

  if (costs.isLoading || trend.isLoading || videos.isLoading) return <LoadingBlock />;
  const err = costs.error ?? trend.error ?? videos.error;
  if (err || !costs.data || !trend.data || !videos.data) return <ErrorBlock error={err} />;
  const c = costs.data;
  const totalCost30 = c.daily.reduce((n, d) => n + d.cost, 0);
  const requests30 = c.daily.reduce((n, d) => n + d.requests, 0);
  const t = trend.data.trend;
  const runs = t.reduce((n, d) => n + d.success + d.failed + d.other, 0);
  const failed = t.reduce((n, d) => n + d.failed, 0);
  const publications = videos.data.publications.map((p) => ({
    label: p.simulated ? 'Simulated (demo)' : titleCase(p.publicationStatus),
    count: p.count,
  }));

  return (
    <div className="mx-auto max-w-[1400px] space-y-4 p-6">
      <PageHeader title="Analytics" description="Execution outcomes, estimated API costs and video output over time." />
      {!c.pricing.lastVerifiedAt ? (
        <div className="rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-muted">
          <span className="font-medium text-warning">Pricing not verified.</span> Cost figures are calculated from the pricing table in{' '}
          <Link to="/settings?tab=pricing" className="text-accent hover:underline">
            Settings
          </Link>
          , which is empty (0) until an administrator enters current prices from the providers' official pricing pages.
        </div>
      ) : (
        <p className="text-xs text-faint">
          Estimated with pricing verified on {formatDateTime(c.pricing.lastVerifiedAt)}
          {c.pricing.sourceNote ? ` (${c.pricing.sourceNote})` : ''}. Estimates are not invoices.
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile label="Estimated cost, 30 days" value={formatCost(totalCost30, c.pricing.currency)} />
        <StatTile label="Provider requests, 30 days" value={formatNumber(requests30)} />
        <StatTile label="Executions, 30 days" value={formatNumber(runs)} hint={`${failed} failed`} tone={failed ? 'warning' : 'default'} />
        <StatTile
          label="Average video"
          value={formatSeconds(videos.data.averages.durationSeconds)}
          hint={`${formatBytes(videos.data.averages.fileSizeBytes)} · ${formatCost(videos.data.averages.estimatedCost)}`}
        />
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="Executions per day"
          description="Last 30 days, by outcome"
          data={t}
          columns={[
            { key: 'date', label: 'Date' },
            { key: 'success', label: 'Succeeded' },
            { key: 'other', label: 'Other' },
            { key: 'failed', label: 'Failed' },
          ]}
        >
          <BarSeriesChart
            data={t}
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
          title="Estimated cost per day"
          description="Real-mode usage only (demo usage costs nothing)"
          data={c.daily}
          columns={[
            { key: 'date', label: 'Date' },
            { key: 'cost', label: 'Cost', format: (v) => formatCost(Number(v)) },
            { key: 'requests', label: 'Requests' },
            { key: 'tokens', label: 'Tokens' },
          ]}
        >
          <BarSeriesChart
            data={c.daily}
            xKey="date"
            xFormat={shortDate}
            format={(v) => formatCost(v)}
            series={[{ key: 'cost', label: 'Estimated cost', color: 'var(--chart-blue)' }]}
          />
        </ChartCard>
        <ChartCard
          title="Monthly cost"
          description="Last 12 months"
          data={c.monthly}
          columns={[
            { key: 'month', label: 'Month' },
            { key: 'cost', label: 'Cost', format: (v) => formatCost(Number(v)) },
            { key: 'requests', label: 'Requests' },
          ]}
        >
          {c.monthly.length ? (
            <BarSeriesChart
              data={c.monthly}
              xKey="month"
              format={(v) => formatCost(v)}
              series={[{ key: 'cost', label: 'Estimated cost', color: 'var(--chart-blue)' }]}
            />
          ) : (
            <p className="py-10 text-center text-sm text-muted">No usage recorded yet.</p>
          )}
        </ChartCard>
        <ChartCard
          title="Requests by provider"
          description="All time; simulated requests counted separately"
          data={c.byProvider}
          columns={[
            { key: 'provider', label: 'Provider' },
            { key: 'requests', label: 'Requests' },
            { key: 'demoRequests', label: 'Simulated' },
            { key: 'cost', label: 'Cost', format: (v) => formatCost(Number(v)) },
          ]}
        >
          {c.byProvider.length ? (
            <BarSeriesChart
              layout="vertical"
              height={Math.max(140, c.byProvider.length * 34)}
              data={c.byProvider.map((p) => ({ ...p, real: p.requests - p.demoRequests }))}
              xKey="provider"
              stacked
              series={[
                { key: 'real', label: 'Real', color: 'var(--chart-blue)' },
                { key: 'demoRequests', label: 'Simulated', color: 'var(--chart-orange)' },
              ]}
            />
          ) : (
            <p className="py-10 text-center text-sm text-muted">No usage recorded yet.</p>
          )}
        </ChartCard>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="Videos by status"
          data={videos.data.byStatus}
          columns={[
            { key: 'status', label: 'Status' },
            { key: 'count', label: 'Videos' },
          ]}
        >
          <BarSeriesChart
            layout="vertical"
            height={Math.max(120, videos.data.byStatus.length * 34)}
            data={videos.data.byStatus.map((s) => ({ ...s, status: titleCase(s.status) }))}
            xKey="status"
            series={[{ key: 'count', label: 'Videos', color: 'var(--chart-blue)' }]}
          />
        </ChartCard>
        <ChartCard
          title="Uploads by publication status"
          data={publications}
          columns={[
            { key: 'label', label: 'Status' },
            { key: 'count', label: 'Uploads' },
          ]}
        >
          {publications.length ? (
            <BarSeriesChart
              layout="vertical"
              height={Math.max(120, publications.length * 34)}
              data={publications}
              xKey="label"
              series={[{ key: 'count', label: 'Uploads', color: 'var(--chart-blue)' }]}
            />
          ) : (
            <p className="py-10 text-center text-sm text-muted">No uploads yet.</p>
          )}
        </ChartCard>
      </div>
      <Card>
        <CardHeader title="Most expensive recent executions" />
        {c.perExecution.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted">No executions with a recorded cost.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {c.perExecution.map((e) => (
                <tr key={e.id} className="border-t border-line first:border-0">
                  <td className="px-4 py-2">
                    <Link to={`/executions/${e.id}`} className="hover:text-accent">
                      {e.workflow.name}
                    </Link>
                  </td>
                  <td className="px-2 py-2 text-xs text-muted">
                    {e.video ? (
                      <Link to={`/videos/${e.video.id}`} className="hover:text-accent">
                        {e.video.title}
                      </Link>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-2 py-2 text-xs text-muted">{formatDateTime(e.createdAt)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{formatCost(e.estimatedCost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
