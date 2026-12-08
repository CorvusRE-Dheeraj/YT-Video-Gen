import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Copy, Download, MoreHorizontal, Play, Plus, Trash2, Upload, Workflow as WorkflowIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { ExecutionStatusBadge } from '../components/status';
import { ConfirmDialog, Dialog, Menu } from '../components/ui/dialog';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBlock,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Pagination,
  Select,
  Switch,
  Textarea,
} from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { api, errorMessage } from '../lib/api';
import { relativeTime } from '../lib/format';
import type { Paginated, WorkflowSummary } from '../lib/types';
import { usePageTitle } from '../stores/header';

export function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export async function exportWorkflow(id: string, name: string) {
  const data = await api.get(`/workflows/${id}/export`);
  downloadJson(`${name.replace(/[^A-Za-z0-9_-]+/g, '-') || 'workflow'}.workflow.json`, data);
}

function NewWorkflowDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState<'video-youtube' | 'blank'>('video-youtube');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>('/workflows', { name, description: description || null, template }),
    onSuccess: async (wf) => {
      await qc.invalidateQueries({ queryKey: ['workflows'] });
      onOpenChange(false);
      void navigate(`/workflows/${wf.id}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="New workflow"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim()} loading={create.isPending} onClick={() => create.mutate()}>
            Create
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <Field label="Name" htmlFor="wf-name">
          <Input
            id="wf-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            autoFocus
            placeholder="Daily AI explainer"
          />
        </Field>
        <Field label="Description" htmlFor="wf-desc">
          <Textarea id="wf-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
        </Field>
        <Field label="Start from" htmlFor="wf-template">
          <Select id="wf-template" value={template} onChange={(e) => setTemplate(e.target.value as typeof template)}>
            <option value="video-youtube">AI video → YouTube (schedule, Gemini, video, voice, subtitles, render, upload)</option>
            <option value="blank">Blank (manual trigger only)</option>
          </Select>
        </Field>
      </form>
    </Dialog>
  );
}

export default function Workflows() {
  usePageTitle('Workflows');
  const canEdit = useCan('EDITOR');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [newOpen, setNewOpen] = useState(params.get('new') === '1');
  const [deleting, setDeleting] = useState<WorkflowSummary | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (params.get('new') === '1') {
      setNewOpen(true);
      params.delete('new');
      setParams(params, { replace: true });
    }
  }, [params, setParams]);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['workflows', page, search, status],
    queryFn: () => api.get<Paginated<WorkflowSummary>>('/workflows', { page, pageSize: 20, search, status }),
    placeholderData: (prev) => prev,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ['workflows'] });

  const toggle = useMutation({
    mutationFn: (w: WorkflowSummary) => api.post(`/workflows/${w.id}/${w.status === 'ACTIVE' ? 'deactivate' : 'activate'}`),
    onSuccess: (_d, w) => {
      toast.success(w.status === 'ACTIVE' ? 'Workflow deactivated' : 'Workflow activated');
      void invalidate();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const execute = useMutation({
    mutationFn: (w: WorkflowSummary) =>
      api.post<{ execution: { id: string } }>(`/workflows/${w.id}/execute`, { requestId: crypto.randomUUID() }),
    onSuccess: (r) => {
      toast.success('Execution started', { action: { label: 'View', onClick: () => void navigate(`/executions/${r.execution.id}`) } });
      void invalidate();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const duplicate = useMutation({
    mutationFn: (w: WorkflowSummary) => api.post<{ id: string }>(`/workflows/${w.id}/duplicate`),
    onSuccess: () => {
      toast.success('Workflow duplicated');
      void invalidate();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (w: WorkflowSummary) => api.delete(`/workflows/${w.id}`),
    onSuccess: () => {
      toast.success('Workflow archived');
      setDeleting(null);
      void invalidate();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const onImport = async (file: File) => {
    try {
      if (file.size > 2_000_000) throw new Error('File is too large');
      const json = JSON.parse(await file.text()) as unknown;
      const wf = await api.post<{ id: string }>('/workflows/import', json);
      toast.success('Workflow imported. Credentials must be re-selected before activation.');
      await invalidate();
      void navigate(`/workflows/${wf.id}`);
    } catch (e) {
      toast.error(`Import failed: ${errorMessage(e)}`);
    }
  };

  return (
    <div className="mx-auto max-w-[1400px] p-6">
      <PageHeader
        title="Workflows"
        description="Automations that generate and publish videos on a schedule or on demand."
        actions={
          canEdit ? (
            <>
              <input
                ref={fileRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => e.target.files?.[0] && void onImport(e.target.files[0])}
              />
              <Button onClick={() => fileRef.current?.click()}>
                <Upload className="h-4 w-4" /> Import
              </Button>
              <Button variant="primary" onClick={() => setNewOpen(true)}>
                <Plus className="h-4 w-4" /> New workflow
              </Button>
            </>
          ) : null
        }
      />
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <Input
            placeholder="Search workflows…"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            className="max-w-xs"
            aria-label="Search workflows"
          />
          <Select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            className="w-40"
            aria-label="Filter by status"
          >
            <option value="">All statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="INACTIVE">Inactive</option>
            <option value="DRAFT">Draft</option>
          </Select>
        </div>
        {isLoading ? (
          <LoadingBlock />
        ) : error ? (
          <ErrorBlock error={error} onRetry={() => void refetch()} />
        ) : !data?.items.length ? (
          <EmptyState
            icon={<WorkflowIcon className="h-5 w-5" />}
            title={search || status ? 'No matching workflows' : 'No workflows yet'}
            description="Create a workflow from the AI video → YouTube template to get started."
            action={
              canEdit ? (
                <Button variant="primary" onClick={() => setNewOpen(true)}>
                  <Plus className="h-4 w-4" /> New workflow
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="px-4 py-2 font-medium">Name</th>
                  <th className="px-2 py-2 font-medium">Active</th>
                  <th className="px-2 py-2 font-medium">Schedule</th>
                  <th className="px-2 py-2 font-medium">Last run</th>
                  <th className="px-2 py-2 font-medium">Runs</th>
                  <th className="px-2 py-2 font-medium">Updated</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {data.items.map((w) => (
                  <tr key={w.id} className="border-t border-line hover:bg-surface-2/40">
                    <td className="px-4 py-3">
                      <Link to={`/workflows/${w.id}`} className="font-medium hover:text-accent">
                        {w.name}
                      </Link>
                      <div className="mt-0.5 flex items-center gap-2 text-xs text-muted">
                        <span>{w.nodeCount} nodes</span>
                        {w.isDemo ? <Badge tone="waiting">demo</Badge> : null}
                        {w.status === 'DRAFT' ? <Badge>draft</Badge> : null}
                      </div>
                    </td>
                    <td className="px-2 py-3">
                      <Switch
                        checked={w.status === 'ACTIVE'}
                        disabled={!canEdit || toggle.isPending}
                        onCheckedChange={() => toggle.mutate(w)}
                        label={undefined}
                      />
                      <span className="sr-only">{w.status === 'ACTIVE' ? 'Active' : 'Inactive'}</span>
                    </td>
                    <td className="px-2 py-3 text-xs text-muted">
                      {w.schedule?.enabled ? (
                        <span className="flex items-center gap-1.5">
                          <CalendarClock className="h-3.5 w-3.5 text-accent" aria-hidden />
                          <span>
                            {w.schedule.description}
                            <span className="block text-faint">next {relativeTime(w.schedule.nextRunAt)}</span>
                          </span>
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="px-2 py-3">
                      {w.lastExecution ? (
                        <Link to={`/executions/${w.lastExecution.id}`}>
                          <ExecutionStatusBadge status={w.lastExecution.status} />
                        </Link>
                      ) : (
                        <span className="text-xs text-faint">never</span>
                      )}
                    </td>
                    <td className="px-2 py-3 tabular-nums text-muted">{w.executionCount}</td>
                    <td className="px-2 py-3 text-xs text-muted">{relativeTime(w.updatedAt)}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex justify-end gap-1">
                        {canEdit ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => execute.mutate(w)}
                            disabled={execute.isPending}
                            aria-label={`Execute ${w.name}`}
                          >
                            <Play className="h-3.5 w-3.5" /> Run
                          </Button>
                        ) : null}
                        <Menu
                          trigger={
                            <Button size="icon-sm" variant="ghost" aria-label={`More actions for ${w.name}`}>
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          }
                          items={[
                            {
                              label: 'Open in builder',
                              icon: <WorkflowIcon className="h-4 w-4" />,
                              onSelect: () => void navigate(`/workflows/${w.id}`),
                            },
                            {
                              label: 'Duplicate',
                              icon: <Copy className="h-4 w-4" />,
                              onSelect: () => duplicate.mutate(w),
                              disabled: !canEdit,
                            },
                            {
                              label: 'Export JSON',
                              icon: <Download className="h-4 w-4" />,
                              onSelect: () => void exportWorkflow(w.id, w.name).catch((e) => toast.error(errorMessage(e))),
                            },
                            'separator',
                            {
                              label: 'Archive',
                              icon: <Trash2 className="h-4 w-4" />,
                              danger: true,
                              onSelect: () => setDeleting(w),
                              disabled: !canEdit,
                            },
                          ]}
                        />
                      </div>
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
      <NewWorkflowDialog open={newOpen} onOpenChange={setNewOpen} />
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => !v && setDeleting(null)}
        title="Archive workflow?"
        description={`"${deleting?.name}" will be deactivated and hidden. Its executions and videos are kept.`}
        confirmLabel="Archive"
        danger
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}
