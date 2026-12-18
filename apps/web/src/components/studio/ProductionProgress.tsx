import { TERMINAL_EXECUTION_STATUSES } from '@studio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  Film,
  Hourglass,
  Loader2,
  RefreshCw,
  Repeat,
  ShieldCheck,
  Square,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { useCan } from '../../hooks/auth';
import { useEventStream } from '../../hooks/sse';
import { api, errorMessage } from '../../lib/api';
import { cn, formatDateTime, formatDuration } from '../../lib/format';
import type { ExecutionDetail, ExecutionLog } from '../../lib/types';
import { ExecutionStatusBadge } from '../status';
import { Badge, Button, Card, CardHeader, LoadingBlock } from '../ui/primitives';
import { buildStages, type StageStatus } from './stages';

const META: Record<
  StageStatus,
  { label: string; icon: LucideIcon; tone: string; badge: 'neutral' | 'success' | 'danger' | 'warning' | 'info' | 'waiting' }
> = {
  pending: { label: 'Pending', icon: Circle, tone: 'text-faint', badge: 'neutral' },
  running: { label: 'Running', icon: Loader2, tone: 'text-info', badge: 'info' },
  completed: { label: 'Completed', icon: CheckCircle2, tone: 'text-success', badge: 'success' },
  retrying: { label: 'Retrying', icon: Repeat, tone: 'text-warning', badge: 'warning' },
  waiting: { label: 'Waiting for provider', icon: Hourglass, tone: 'text-warning', badge: 'waiting' },
  fallback: { label: 'Using fallback', icon: RefreshCw, tone: 'text-info', badge: 'info' },
  failed: { label: 'Failed', icon: XCircle, tone: 'text-danger', badge: 'danger' },
  cancelled: { label: 'Cancelled', icon: Ban, tone: 'text-muted', badge: 'neutral' },
  skipped: { label: 'Skipped', icon: Circle, tone: 'text-faint', badge: 'neutral' },
  approval: { label: 'Waiting for approval', icon: ShieldCheck, tone: 'text-warning', badge: 'waiting' },
};

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function until(iso: string, now: number) {
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return 'any moment';
  const s = Math.ceil(ms / 1000);
  return s >= 60 ? `in ${Math.floor(s / 60)} min ${s % 60} s` : `in ${s} s`;
}

/**
 * Live production timeline for one execution. Reads the persisted node states (the engine's source
 * of truth) every 2 s while the run is active, and refreshes immediately on server-sent events.
 * The browser never drives the run: closing this page does not stop or change it.
 */
export function ProductionProgress({ executionId, demoMode }: { executionId: string; demoMode: boolean }) {
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const q = useQuery({
    queryKey: ['execution', executionId],
    queryFn: () => api.get<ExecutionDetail>(`/executions/${executionId}`),
    refetchInterval: (query) => {
      const s = query.state.data?.status;
      return s && TERMINAL_EXECUTION_STATUSES.includes(s) ? false : 2000;
    },
  });
  const detail = q.data;
  const live = !!detail && !TERMINAL_EXECUTION_STATUSES.includes(detail.status);
  const logs = useQuery({
    queryKey: ['execution-logs', executionId, 'recent'],
    queryFn: () => api.get<{ items: ExecutionLog[] }>(`/executions/${executionId}/logs`, { pageSize: 200 }).then((r) => r.items),
    refetchInterval: live ? 3000 : false,
    enabled: !!detail,
  });
  useEventStream<{ type: string }>(live ? `/executions/${executionId}/events` : null, (ev) => {
    if (ev.type === 'node.status' || ev.type === 'execution.status') void qc.invalidateQueries({ queryKey: ['execution', executionId] });
  });
  const now = useNow(live);
  const cancel = useMutation({
    mutationFn: () => api.post(`/executions/${executionId}/cancel`),
    onSuccess: () => {
      toast.info('Cancellation requested');
      void qc.invalidateQueries({ queryKey: ['execution', executionId] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (q.isLoading || !detail) return <LoadingBlock />;
  const stages = buildStages(detail);
  const started = detail.startedAt ?? detail.createdAt;
  const end = detail.completedAt ? new Date(detail.completedAt).getTime() : now;
  const elapsed = Math.max(0, end - new Date(started).getTime());
  const relevant = stages.filter((s) => s.status !== 'skipped');
  const done = relevant.filter((s) => s.status === 'completed' || s.status === 'fallback').length;
  const pct = detail.status === 'SUCCESS' ? 100 : Math.round((done / Math.max(1, relevant.length)) * 100);
  const retries = detail.nodes.reduce((a, n) => a + Math.max(0, n.attempt - 1), 0);
  const waiting = stages.find((s) => s.status === 'waiting' || s.status === 'retrying');
  const upload = detail.uploads.find((u) => u.youtubeUrl && !u.isSimulated && u.youtubeVideoId);
  const simulated = detail.uploads.find((u) => u.isSimulated);
  const recentLogs = (logs.data ?? []).filter((l) => l.level !== 'debug').slice(-8);

  return (
    <Card data-testid="production-progress" aria-live="polite">
      <CardHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            Production progress <ExecutionStatusBadge status={detail.status} />
            {detail.isDemo || demoMode ? <Badge tone="neutral">Demo run</Badge> : null}
          </span>
        }
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5" /> {formatDuration(elapsed)} elapsed
            </span>
            <span>Started {formatDateTime(started)}</span>
            {retries ? (
              <span>
                {retries} retr{retries === 1 ? 'y' : 'ies'}
              </span>
            ) : null}
          </span>
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {live && canEdit ? (
              <Button
                size="sm"
                variant="danger"
                onClick={() => cancel.mutate()}
                loading={cancel.isPending}
                disabled={detail.cancelRequested}
                data-testid="cancel-generation"
              >
                <Square className="h-3.5 w-3.5 fill-current" /> {detail.cancelRequested ? 'Cancelling…' : 'Cancel generation'}
              </Button>
            ) : null}
            <Link to={`/executions/${detail.id}`}>
              <Button size="sm" variant="outline">
                Execution details
              </Button>
            </Link>
          </div>
        }
      />
      <div className="px-4 pb-1 pt-3 sm:px-5">
        <div
          className="h-1.5 overflow-hidden rounded-full bg-surface-3"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Overall progress"
        >
          <div
            className={cn('h-full rounded-full transition-all', detail.status === 'FAILED' ? 'bg-danger' : 'bg-accent')}
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      {waiting?.retryAt && live ? (
        <div
          role="status"
          className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm sm:mx-5"
          data-testid="provider-wait"
        >
          <Hourglass className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span>
            <span className="font-medium">{waiting.label}:</span> the provider is busy. The next attempt is scheduled{' '}
            {until(waiting.retryAt, now)} ({formatDateTime(waiting.retryAt)}). It resumes on the server, also if you close this page.
          </span>
        </div>
      ) : null}

      <ol className="grid gap-x-6 px-4 py-3 sm:px-5 md:grid-cols-2" data-testid="stage-list">
        {stages.map((s, i) => {
          const m = META[s.status];
          const Icon = m.icon;
          return (
            <li
              key={s.id}
              className="flex items-start gap-3 border-b border-line/60 py-2.5 last:border-0"
              data-testid={`stage-${s.id}`}
              data-status={s.status}
            >
              <span className={cn('mt-0.5', m.tone)}>
                <Icon className={cn('h-4.5 w-4.5', s.status === 'running' && 'animate-spin')} aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn('text-sm', s.status === 'skipped' ? 'text-faint' : 'font-medium')}>
                    {i + 1}. {s.label}
                  </span>
                  <Badge tone={m.badge}>{m.label}</Badge>
                  {s.attempts > 1 ? <span className="text-xs text-muted">attempt {s.attempts}</span> : null}
                  {s.durationMs != null && (s.status === 'completed' || s.status === 'fallback') ? (
                    <span className="text-xs text-faint">{formatDuration(s.durationMs)}</span>
                  ) : null}
                </div>
                {s.retryAt && (s.status === 'waiting' || s.status === 'retrying') ? (
                  <p className="mt-0.5 text-xs text-muted">Next attempt {formatDateTime(s.retryAt)}</p>
                ) : null}
                {s.status === 'approval' ? (
                  <p className="mt-0.5 text-xs text-muted">
                    <Link to={`/executions/${detail.id}`} className="text-accent hover:underline">
                      Review and approve the video
                    </Link>{' '}
                    before it is uploaded.
                  </p>
                ) : null}
                {s.error && (s.status === 'failed' || s.status === 'retrying' || s.status === 'waiting') ? (
                  <p className="mt-0.5 break-words text-xs text-danger">{s.error}</p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {detail.status === 'FAILED' && detail.errorMessage ? (
        <div
          role="alert"
          className="mx-4 mb-3 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm sm:mx-5"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <span className="break-words">{detail.errorMessage}</span>
        </div>
      ) : null}

      {detail.video || upload || simulated ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 sm:px-5" data-testid="progress-results">
          {detail.video ? (
            <Link to={`/videos/${detail.video.id}`}>
              <Button size="sm" variant="primary">
                <Film className="h-3.5 w-3.5" /> Open video
              </Button>
            </Link>
          ) : null}
          {upload?.youtubeUrl ? (
            <a href={upload.youtubeUrl} target="_blank" rel="noreferrer noopener">
              <Button size="sm" variant="outline">
                <ExternalLink className="h-3.5 w-3.5" /> Open on YouTube ({upload.privacyStatus})
              </Button>
            </a>
          ) : null}
          {simulated && !upload ? <Badge tone="neutral">Simulated upload — not on YouTube</Badge> : null}
        </div>
      ) : null}

      {recentLogs.length ? (
        <details className="border-t border-line px-4 py-3 sm:px-5" open={detail.status === 'FAILED'}>
          <summary className="cursor-pointer text-xs font-medium text-muted">Recent log entries</summary>
          <ul className="mt-2 space-y-1 font-mono text-[11.5px]">
            {recentLogs.map((l) => (
              <li
                key={l.id}
                className={cn('break-words', l.level === 'error' ? 'text-danger' : l.level === 'warn' ? 'text-warning' : 'text-muted')}
              >
                <span className="text-faint">{new Date(l.timestamp).toLocaleTimeString()}</span> {l.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Card>
  );
}
