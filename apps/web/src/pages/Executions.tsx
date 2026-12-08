import { useQuery } from '@tanstack/react-query';
import { EXECUTION_STATUSES, TRIGGER_TYPES } from '@studio/shared';
import { History } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ExecutionStatusBadge, PublicationBadge } from '../components/status';
import { Badge, Card, EmptyState, ErrorBlock, Input, LoadingBlock, PageHeader, Pagination, Select } from '../components/ui/primitives';
import { api } from '../lib/api';
import { formatCost, formatDateTime, formatDuration, titleCase } from '../lib/format';
import type { ExecutionListItem, Paginated } from '../lib/types';
import { usePageTitle } from '../stores/header';

export default function Executions() {
  usePageTitle('Executions');
  const [params, setParams] = useSearchParams();
  const [page, setPage] = useState(1);
  const status = params.get('status') ?? '';
  const triggerType = params.get('trigger') ?? '';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const sort = params.get('sort') ?? 'createdAt';
  const setFilter = (k: string, v: string) => {
    if (v) params.set(k, v);
    else params.delete(k);
    setParams(params, { replace: true });
    setPage(1);
  };
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['executions', page, status, triggerType, from, to, sort],
    queryFn: () =>
      api.get<Paginated<ExecutionListItem>>('/executions', {
        page,
        pageSize: 25,
        status,
        triggerType,
        sort,
        from: from ? new Date(from).toISOString() : undefined,
        to: to ? new Date(`${to}T23:59:59`).toISOString() : undefined,
      }),
    placeholderData: (p) => p,
    refetchInterval: 15_000,
  });

  return (
    <div className="mx-auto max-w-[1400px] p-6">
      <PageHeader title="Executions" description="Every workflow run with status, duration, cost and results." />
      <Card>
        <div className="flex flex-wrap items-end gap-2 border-b border-line p-3">
          <Select value={status} onChange={(e) => setFilter('status', e.target.value)} className="w-48" aria-label="Status">
            <option value="">All statuses</option>
            {EXECUTION_STATUSES.map((s) => (
              <option key={s} value={s}>
                {titleCase(s)}
              </option>
            ))}
          </Select>
          <Select value={triggerType} onChange={(e) => setFilter('trigger', e.target.value)} className="w-40" aria-label="Trigger">
            <option value="">All triggers</option>
            {TRIGGER_TYPES.map((s) => (
              <option key={s} value={s}>
                {titleCase(s)}
              </option>
            ))}
          </Select>
          <label className="text-xs text-muted">
            From
            <Input type="date" value={from} onChange={(e) => setFilter('from', e.target.value)} className="mt-0.5 w-40" />
          </label>
          <label className="text-xs text-muted">
            To
            <Input type="date" value={to} onChange={(e) => setFilter('to', e.target.value)} className="mt-0.5 w-40" />
          </label>
          <Select
            value={sort}
            onChange={(e) => setFilter('sort', e.target.value === 'createdAt' ? '' : e.target.value)}
            className="w-44"
            aria-label="Sort"
          >
            <option value="createdAt">Newest first</option>
            <option value="duration">Longest duration</option>
            <option value="estimatedCost">Highest cost</option>
          </Select>
        </div>
        {isLoading ? (
          <LoadingBlock />
        ) : error ? (
          <ErrorBlock error={error} onRetry={() => void refetch()} />
        ) : !data?.items.length ? (
          <EmptyState
            icon={<History className="h-5 w-5" />}
            title="No executions"
            description="Runs appear here when a workflow is executed manually, by schedule or by webhook."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="px-4 py-2 font-medium">Workflow</th>
                  <th className="px-2 py-2 font-medium">Status</th>
                  <th className="px-2 py-2 font-medium">Trigger</th>
                  <th className="px-2 py-2 font-medium">Started</th>
                  <th className="px-2 py-2 font-medium">Duration</th>
                  <th className="px-2 py-2 font-medium">Est. cost</th>
                  <th className="px-2 py-2 font-medium">Video</th>
                  <th className="px-4 py-2 font-medium">YouTube</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.id} className="border-t border-line hover:bg-surface-2/40">
                    <td className="px-4 py-2.5">
                      <Link to={`/executions/${e.id}`} className="font-medium hover:text-accent">
                        {e.workflow.name}
                      </Link>
                      <div className="font-mono text-[11px] text-faint">
                        {e.id}
                        {e.isDemo ? (
                          <Badge tone="waiting" className="ml-2">
                            demo
                          </Badge>
                        ) : null}
                        {e.retryOfId ? (
                          <Badge tone="info" className="ml-1">
                            retry
                          </Badge>
                        ) : null}
                      </div>
                      {e.errorMessage ? (
                        <p className="max-w-md truncate text-xs text-danger" title={e.errorMessage}>
                          {e.errorMessage}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-2 py-2.5">
                      <ExecutionStatusBadge status={e.status} />
                    </td>
                    <td className="px-2 py-2.5 text-xs text-muted">{titleCase(e.triggerType)}</td>
                    <td className="px-2 py-2.5 text-xs text-muted">{formatDateTime(e.startedAt ?? e.createdAt)}</td>
                    <td className="px-2 py-2.5 text-xs tabular-nums text-muted">{formatDuration(e.duration)}</td>
                    <td className="px-2 py-2.5 text-xs tabular-nums text-muted">{e.isDemo ? '—' : formatCost(e.estimatedCost)}</td>
                    <td className="px-2 py-2.5 text-xs">
                      {e.video ? (
                        <Link to={`/videos/${e.video.id}`} className="block max-w-[200px] truncate hover:text-accent">
                          {e.video.title}
                        </Link>
                      ) : (
                        <span className="text-faint">—</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {e.youtubeUploads[0] ? (
                        <PublicationBadge upload={e.youtubeUploads[0]} />
                      ) : (
                        <span className="text-xs text-faint">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && data.total > data.pageSize ? (
          <Pagination page={page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        ) : null}
      </Card>
    </div>
  );
}
