import { describeInterval } from '@studio/node-registry';
import { TERMINAL_EXECUTION_STATUSES, type ValidationIssue } from '@studio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Clock, Pause, Pencil, Play, Plus, Power, Square, Wallet, Workflow } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { ExecutionStatusBadge } from '../components/status';
import { ConfirmDialog } from '../components/ui/dialog';
import { Badge, Button, Card, EmptyState, ErrorBlock, Input, LoadingBlock, PageHeader } from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { useSettings } from '../hooks/queries';
import { ApiError, api, errorMessage } from '../lib/api';
import { formatCost, formatDateTime, relativeTime } from '../lib/format';
import type { Paginated, WorkflowSummary } from '../lib/types';
import { usePageTitle } from '../stores/header';

function scheduleText(w: WorkflowSummary) {
  const t = w.scheduleTrigger;
  if (!t) return 'No schedule';
  if (t.mode === 'cron') return w.schedule?.description ?? `Cron: ${t.cron ?? '—'}`;
  return describeInterval(t.interval, t.unit);
}

/**
 * Automations are workflows with an enabled Schedule Trigger. Scheduling, overlap protection and
 * duplicate-upload protection all stay in the backend scheduler; this page only shows the state and
 * calls activate / deactivate / execute / cancel. Nothing is activated without a click here.
 */
export default function AutomationPage() {
  usePageTitle('Automation');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canEdit = useCan('EDITOR');
  const settings = useSettings();
  const demoMode = settings.data?.mode.demoMode ?? true;
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<{ wf: WorkflowSummary; action: 'activate' | 'deactivate' | 'run' } | null>(null);
  const list = useQuery({
    queryKey: ['workflows', 'automations'],
    queryFn: () => api.get<Paginated<WorkflowSummary>>('/workflows', { pageSize: 100, sort: 'updatedAt' }),
    refetchInterval: 15_000,
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['workflows'] });

  const activation = useMutation({
    mutationFn: ({ wf, on }: { wf: WorkflowSummary; on: boolean }) => api.post(`/workflows/${wf.id}/${on ? 'activate' : 'deactivate'}`),
    onSuccess: (_r, { on }) => {
      toast.success(on ? 'Automation activated' : 'Automation paused');
      setPending(null);
      refresh();
    },
    onError: (e) => {
      const issues = e instanceof ApiError && Array.isArray(e.details) ? (e.details as ValidationIssue[]) : [];
      const first = issues.find((i) => i.severity === 'error');
      toast.error(first ? `${errorMessage(e)}: ${first.message}` : errorMessage(e));
    },
  });
  const run = useMutation({
    mutationFn: (wf: WorkflowSummary) =>
      api.post<{ execution: { id: string } }>(`/workflows/${wf.id}/execute`, { requestId: crypto.randomUUID() }),
    onSuccess: (r, wf) => {
      setPending(null);
      toast.success('Run started', {
        action: {
          label: 'Watch',
          onClick: () =>
            navigate(wf.studio ? `/create?workflow=${wf.id}&mode=automation&execution=${r.execution.id}` : `/executions/${r.execution.id}`),
        },
      });
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const cancel = useMutation({
    mutationFn: (executionId: string) => api.post(`/executions/${executionId}/cancel`),
    onSuccess: () => {
      toast.info('Cancellation requested');
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (list.isLoading) return <LoadingBlock />;
  if (list.error) return <ErrorBlock error={list.error} />;
  const automations = (list.data?.items ?? []).filter((w) => w.hasSchedule && w.name.toLowerCase().includes(search.trim().toLowerCase()));
  const active = automations.filter((w) => w.status === 'ACTIVE').length;
  const budget = settings.data?.budget;

  return (
    <div>
      <PageHeader
        title="Automation"
        description="Generate and publish videos on a schedule. Runs happen on the server; overlapping runs are skipped and each video is uploaded at most once."
        actions={
          canEdit ? (
            <Link to="/create?mode=automation">
              <Button variant="primary" data-testid="new-automation">
                <Plus className="h-4 w-4" /> New automation
              </Button>
            </Link>
          ) : undefined
        }
      />

      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <Card className="p-4">
          <p className="text-xs text-muted">Active automations</p>
          <p className="mt-1 text-2xl font-semibold" data-testid="automations-active">
            {active} <span className="text-sm font-normal text-muted">of {automations.length}</span>
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs text-muted">Daily limits</p>
          <p className="mt-1 text-sm">
            {budget?.maxVideosPerDay != null ? `${budget.maxVideosPerDay} videos/day` : 'No video limit'} ·{' '}
            {budget?.dailyBudget != null ? `${formatCost(budget.dailyBudget)}/day` : 'no cost limit'}
          </p>
          <Link to="/settings" className="mt-1 inline-flex items-center gap-1 text-xs text-accent hover:underline">
            <Wallet className="h-3 w-3" /> Edit limits in Settings
          </Link>
        </Card>
        <Card className="p-4">
          <p className="text-xs text-muted">Mode</p>
          <p className="mt-1 text-sm">
            {demoMode ? 'Demo — scheduled runs use labelled demo media, no external requests' : 'Real — scheduled runs call real providers'}
          </p>
        </Card>
      </div>

      <div className="mb-3 max-w-xs">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search automations…"
          aria-label="Search automations"
        />
      </div>

      {automations.length === 0 ? (
        <Card>
          <EmptyState
            icon={<CalendarClock className="h-5 w-5" />}
            title={search ? 'No automation matches' : 'No automations yet'}
            description="Create one here, or use “Save as automation” on the Create Video page."
            action={
              canEdit ? (
                <Link to="/create?mode=automation">
                  <Button variant="primary">
                    <Plus className="h-4 w-4" /> New automation
                  </Button>
                </Link>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2" data-testid="automation-list">
          {automations.map((w) => {
            const isActive = w.status === 'ACTIVE';
            const runningId = w.lastExecution && !TERMINAL_EXECUTION_STATUSES.includes(w.lastExecution.status) ? w.lastExecution.id : null;
            const editHref = w.studio ? `/create?workflow=${w.id}&mode=automation` : `/workflows/${w.id}`;
            return (
              <Card key={w.id} className="flex flex-col p-4" data-testid="automation-card">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <Link to={editHref} className="block truncate font-semibold hover:underline">
                      {w.name}
                    </Link>
                    <p className="mt-0.5 flex items-center gap-1.5 text-sm text-muted">
                      <Clock className="h-3.5 w-3.5" /> {scheduleText(w)}
                      {w.scheduleTrigger?.timezone ? <span className="text-faint">· {w.scheduleTrigger.timezone}</span> : null}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
                    {isActive ? (
                      <Badge tone="success" dot>
                        Active
                      </Badge>
                    ) : (
                      <Badge dot>Paused</Badge>
                    )}
                    {w.publicUpload ? <Badge tone="warning">Public</Badge> : null}
                    {w.isDemo ? <Badge tone="neutral">Demo</Badge> : null}
                  </div>
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <div>
                    <dt className="text-xs text-muted">Next run</dt>
                    <dd title={formatDateTime(w.schedule?.nextRunAt)}>
                      {isActive && w.schedule?.nextRunAt ? relativeTime(w.schedule.nextRunAt) : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted">Last run</dt>
                    <dd className="flex items-center gap-1.5">
                      {w.lastExecution ? (
                        <>
                          <Link
                            to={`/executions/${w.lastExecution.id}`}
                            className="hover:underline"
                            title={formatDateTime(w.lastExecution.createdAt)}
                          >
                            {relativeTime(w.lastExecution.createdAt)}
                          </Link>
                          <ExecutionStatusBadge status={w.lastExecution.status} />
                        </>
                      ) : (
                        '—'
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted">Total runs</dt>
                    <dd>{w.executionCount}</dd>
                  </div>
                </dl>
                {canEdit ? (
                  <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-3">
                    {isActive ? (
                      <Button size="sm" onClick={() => setPending({ wf: w, action: 'deactivate' })} data-testid="automation-deactivate">
                        <Pause className="h-3.5 w-3.5" /> Pause
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => setPending({ wf: w, action: 'activate' })}
                        data-testid="automation-activate"
                      >
                        <Power className="h-3.5 w-3.5" /> Activate
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setPending({ wf: w, action: 'run' })}
                      disabled={!!runningId}
                      data-testid="automation-run"
                    >
                      <Play className="h-3.5 w-3.5" /> Run now
                    </Button>
                    {runningId ? (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => cancel.mutate(runningId)}
                        loading={cancel.isPending && cancel.variables === runningId}
                      >
                        <Square className="h-3.5 w-3.5 fill-current" /> Cancel current run
                      </Button>
                    ) : null}
                    <Link to={editHref}>
                      <Button size="sm" variant="ghost">
                        <Pencil className="h-3.5 w-3.5" /> Edit
                      </Button>
                    </Link>
                    <Link to={`/workflows/${w.id}`}>
                      <Button size="sm" variant="ghost">
                        <Workflow className="h-3.5 w-3.5" /> Builder
                      </Button>
                    </Link>
                  </div>
                ) : null}
              </Card>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={pending?.action === 'activate'}
        onOpenChange={(v) => !v && setPending(null)}
        title={`Activate “${pending?.wf.name ?? ''}”?`}
        description={
          demoMode
            ? `It will run ${scheduleText(pending?.wf ?? ({} as WorkflowSummary)).toLowerCase()} in demo mode.`
            : `It will run ${scheduleText(pending?.wf ?? ({} as WorkflowSummary)).toLowerCase()} against real providers${pending?.wf.publicUpload ? ' and publish videos PUBLICLY on YouTube' : ''}.`
        }
        confirmLabel="Activate"
        danger={!!pending?.wf.publicUpload && !demoMode}
        {...(pending?.wf.publicUpload && !demoMode ? { confirmText: 'PUBLISH PUBLICLY' } : {})}
        loading={activation.isPending}
        onConfirm={() => pending && activation.mutate({ wf: pending.wf, on: true })}
      />
      <ConfirmDialog
        open={pending?.action === 'deactivate'}
        onOpenChange={(v) => !v && setPending(null)}
        title={`Pause “${pending?.wf.name ?? ''}”?`}
        description="No new runs start until you activate it again. A run in progress is not cancelled."
        confirmLabel="Pause"
        loading={activation.isPending}
        onConfirm={() => pending && activation.mutate({ wf: pending.wf, on: false })}
      />
      <ConfirmDialog
        open={pending?.action === 'run'}
        onOpenChange={(v) => !v && setPending(null)}
        title={`Run “${pending?.wf.name ?? ''}” now?`}
        description={
          demoMode
            ? 'Starts one run immediately in demo mode.'
            : `Starts one real run immediately${pending?.wf.publicUpload ? ', which publishes the video PUBLICLY' : ''}. The schedule is not changed.`
        }
        confirmLabel="Run now"
        danger={!!pending?.wf.publicUpload && !demoMode}
        {...(pending?.wf.publicUpload && !demoMode ? { confirmText: 'PUBLISH PUBLICLY' } : {})}
        loading={run.isPending}
        onConfirm={() => pending && run.mutate(pending.wf)}
      />
    </div>
  );
}
