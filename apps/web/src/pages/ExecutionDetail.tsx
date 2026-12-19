import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Background, BackgroundVariant, ReactFlow, ReactFlowProvider, type NodeTypes } from '@xyflow/react';
import { NODE_DEFINITIONS, getNodeDefinition } from '@studio/node-registry';
import { TERMINAL_EXECUTION_STATUSES, type ExecutionEvent } from '@studio/shared';
import { Check, Clapperboard, ExternalLink, RefreshCw, RotateCcw, Square, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { ExecutionStatusBadge, NodeStatusBadge, PublicationBadge } from '../components/status';
import { ConfirmDialog } from '../components/ui/dialog';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CodeBlock,
  ErrorBlock,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Tabs,
  Textarea,
} from '../components/ui/primitives';
import { toFlow, useEditor, type RunState } from '../editor/store';
import { StudioNodeView } from '../editor/StudioNodeView';
import { useCan } from '../hooks/auth';
import { useEventStream } from '../hooks/sse';
import { api, errorMessage } from '../lib/api';
import { formatCost, formatDateTime, formatDuration, formatNumber, titleCase } from '../lib/format';
import type { ExecutionDetail as Detail, ExecutionLog } from '../lib/types';
import { usePageTitle } from '../stores/header';
import { useUi } from '../stores/ui';
import { apiUrl } from '../lib/config';

const nodeTypes: NodeTypes = Object.fromEntries(NODE_DEFINITIONS.map((d) => [d.type, StudioNodeView]));

function ApprovalCard({ detail }: { detail: Detail }) {
  const approval = detail.approvals.find((a) => a.status === 'PENDING');
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const [title, setTitle] = useState(detail.video?.title ?? '');
  const [description, setDescription] = useState(detail.video?.description ?? '');
  const [comment, setComment] = useState('');
  const decide = useMutation({
    mutationFn: (d: 'approve' | 'reject' | 'regenerate') =>
      api.post(`/videos/${detail.video!.id}/${d}`, {
        ...(title && title !== detail.video?.title ? { title } : {}),
        ...(description !== detail.video?.description ? { description } : {}),
        ...(comment ? { comment } : {}),
      }),
    onSuccess: (_r, d) => {
      toast.success(
        d === 'approve'
          ? 'Approved — publishing continues'
          : d === 'reject'
            ? 'Rejected — nothing will be published'
            : 'Regeneration started',
      );
      void qc.invalidateQueries({ queryKey: ['execution', detail.id] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (!approval || !detail.video) return null;
  return (
    <Card className="border-warning/40">
      <CardHeader title="Approval required" description={approval.instructions ?? 'Review the video before it is published.'} />
      <div className="grid gap-4 p-4 lg:grid-cols-2">
        <video
          src={apiUrl(`/api/videos/${detail.video.id}/preview`)}
          controls
          preload="metadata"
          className="aspect-video w-full rounded-lg bg-black"
          aria-label="Video preview"
        >
          <track
            kind="captions"
            src={apiUrl(`/api/videos/${detail.video.id}/subtitles?format=vtt&download=0`)}
            srcLang="en"
            label="Captions"
            default
          />
        </video>
        <fieldset disabled={!canEdit} className="space-y-3">
          <Field label="Title" htmlFor="ap-title">
            <Input id="ap-title" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Description" htmlFor="ap-desc">
            <Textarea
              id="ap-desc"
              value={description}
              maxLength={5000}
              onChange={(e) => setDescription(e.target.value)}
              className="min-h-[100px]"
            />
          </Field>
          <Field label="Comment (optional)" htmlFor="ap-c">
            <Input id="ap-c" value={comment} maxLength={1000} onChange={(e) => setComment(e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => decide.mutate('approve')} loading={decide.isPending && decide.variables === 'approve'}>
              <Check className="h-4 w-4" /> Approve & continue
            </Button>
            <Button onClick={() => decide.mutate('regenerate')} loading={decide.isPending && decide.variables === 'regenerate'}>
              <RefreshCw className="h-4 w-4" /> Regenerate
            </Button>
            <Button variant="danger" onClick={() => decide.mutate('reject')} loading={decide.isPending && decide.variables === 'reject'}>
              <X className="h-4 w-4" /> Reject
            </Button>
          </div>
        </fieldset>
      </div>
    </Card>
  );
}

function Inner({ detail }: { detail: Detail }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canEdit = useCan('EDITOR');
  const theme = useUi((s) => s.theme);
  const [tab, setTab] = useState<'nodes' | 'logs' | 'usage' | 'publish'>('nodes');
  const [selected, setSelected] = useState<string | null>(detail.failedNodeId ?? null);
  const [confirmRetry, setConfirmRetry] = useState(false);
  const [runStates, setRunStates] = useState<Record<string, RunState>>({});
  const live = !TERMINAL_EXECUTION_STATUSES.includes(detail.status);
  const logs = useQuery({
    queryKey: ['execution-logs', detail.id],
    queryFn: () => api.get<{ items: ExecutionLog[] }>(`/executions/${detail.id}/logs`).then((r) => r.items),
    refetchInterval: live ? 3000 : false,
  });

  useEffect(() => {
    const s: Record<string, RunState> = {};
    for (const n of detail.nodes)
      s[n.nodeId] = {
        status: n.status,
        progress: n.progress,
        error: n.errorMessage,
        detail: n.statusDetail ?? null,
        retryAt: n.retryAt ?? null,
      };
    setRunStates(s);
  }, [detail.nodes]);

  // The canvas node component reads run state from the editor store.
  useEffect(() => {
    useEditor.getState().setRunStates(runStates, detail.id);
    useEditor.setState({ issues: [], issuesByNode: {} });
  }, [runStates, detail.id]);

  useEventStream<ExecutionEvent>(live ? `/executions/${detail.id}/events` : null, (ev) => {
    if (ev.type === 'node.status')
      setRunStates((s) => ({
        ...s,
        [ev.nodeId]: {
          ...(s[ev.nodeId] ?? {}),
          status: ev.status,
          error: ev.errorMessage ?? null,
          detail: ev.detail ?? null,
          retryAt: ev.retryAt ?? null,
        },
      }));
    if (ev.type === 'node.progress')
      setRunStates((s) => ({
        ...s,
        [ev.nodeId]: { ...(s[ev.nodeId] ?? { status: 'RUNNING' }), status: 'RUNNING', progress: ev.progress, message: ev.message ?? null },
      }));
    if (ev.type === 'execution.status' || ev.type === 'node.status') void qc.invalidateQueries({ queryKey: ['execution', detail.id] });
  });

  const flow = useMemo(
    () =>
      toFlow({
        nodes: detail.workflowVersion.nodes,
        edges: detail.workflowVersion.edges,
        settings: { overlapPolicy: 'skip', timezone: 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
      }),
    [detail.workflowVersion],
  );
  const nodesWithSel = useMemo(() => flow.nodes.map((n) => ({ ...n, selected: n.id === selected })), [flow.nodes, selected]);

  const retry = useMutation({
    mutationFn: () => api.post<{ execution: { id: string } }>(`/executions/${detail.id}/retry`),
    onSuccess: (r) => {
      toast.success('Retry started from the last successful checkpoint');
      void navigate(`/executions/${r.execution.id}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const cancel = useMutation({
    mutationFn: () => api.post(`/executions/${detail.id}/cancel`),
    onSuccess: () => {
      toast.info('Cancellation requested');
      void qc.invalidateQueries({ queryKey: ['execution', detail.id] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const nodeExec = detail.nodes.find((n) => n.nodeId === selected);
  const realUsage = detail.usage.filter((u) => !u.isDemo);

  return (
    <div className="mx-auto max-w-[1400px] space-y-4 p-6">
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {detail.workflow.name} <ExecutionStatusBadge status={detail.status} />
            {detail.isDemo ? <Badge tone="waiting">DEMO</Badge> : null}
          </span>
        }
        description={
          <span className="font-mono text-xs">
            {detail.id} · {titleCase(detail.triggerType)} · v{detail.workflowVersion.version}
            {detail.retryOfId ? (
              <>
                {' '}
                · retry of{' '}
                <Link to={`/executions/${detail.retryOfId}`} className="text-accent hover:underline">
                  {detail.retryOfId}
                </Link>
              </>
            ) : null}
          </span>
        }
        actions={
          canEdit ? (
            <>
              <Link to={`/workflows/${detail.workflowId}?execution=${detail.id}`}>
                <Button>Open in builder</Button>
              </Link>
              {live ? (
                <Button variant="danger" onClick={() => cancel.mutate()} loading={cancel.isPending} disabled={detail.cancelRequested}>
                  <Square className="h-4 w-4" /> {detail.cancelRequested ? 'Cancelling…' : 'Cancel'}
                </Button>
              ) : null}
              {['FAILED', 'CANCELLED'].includes(detail.status) ? (
                <Button variant="primary" onClick={() => setConfirmRetry(true)}>
                  <RotateCcw className="h-4 w-4" /> Retry
                </Button>
              ) : null}
            </>
          ) : null
        }
      />

      {detail.errorMessage ? (
        <div className="rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger" role="alert">
          <span className="font-medium">{detail.failedNodeId ? `Failed at ${detail.failedNodeId}: ` : ''}</span>
          {detail.errorMessage}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {[
          ['Started', formatDateTime(detail.startedAt)],
          ['Completed', formatDateTime(detail.completedAt)],
          ['Duration', formatDuration(detail.duration)],
          ['Estimated cost', detail.isDemo ? 'Demo (no cost)' : formatCost(detail.estimatedCost)],
          ['Scheduled slot', formatDateTime(detail.scheduledAt)],
        ].map(([k, v]) => (
          <Card key={k} className="px-4 py-3">
            <p className="text-xs text-muted">{k}</p>
            <p className="mt-0.5 text-sm font-medium">{v}</p>
          </Card>
        ))}
      </div>

      <ApprovalCard detail={detail} />

      <Card className="h-[340px] overflow-hidden">
        <ReactFlow
          nodes={nodesWithSel}
          edges={flow.edges}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          fitView
          fitViewOptions={{ padding: 0.15 }}
          onNodeClick={(_e, n) => {
            setSelected(n.id);
            setTab('nodes');
          }}
          colorMode={theme}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--grid)" />
        </ReactFlow>
      </Card>

      <Card>
        <Tabs
          className="px-2"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'nodes', label: 'Nodes' },
            { value: 'logs', label: `Logs${logs.data ? ` (${logs.data.length})` : ''}` },
            { value: 'usage', label: 'API usage' },
            { value: 'publish', label: 'Video & upload' },
          ]}
        />
        {tab === 'nodes' ? (
          <div className="grid min-h-[300px] md:grid-cols-[280px_1fr]">
            <ul className="border-r border-line py-1">
              {detail.nodes.map((n) => (
                <li key={n.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(n.nodeId)}
                    className={`flex w-full items-center justify-between gap-2 px-4 py-2 text-left text-sm hover:bg-surface-2 ${n.nodeId === selected ? 'bg-surface-2' : ''}`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{getNodeDefinition(n.nodeType)?.displayName ?? n.nodeType}</span>
                      <span className="block font-mono text-[11px] text-faint">
                        {n.nodeId} · {formatDuration(n.durationMs)}
                      </span>
                    </span>
                    <NodeStatusBadge status={n.status} />
                  </button>
                </li>
              ))}
            </ul>
            <div className="min-w-0 space-y-3 p-4">
              {!nodeExec ? (
                <p className="text-sm text-muted">Select a node to see its input, output and error.</p>
              ) : (
                <>
                  <div className="flex flex-wrap gap-3 text-xs text-muted">
                    <span>Started {formatDateTime(nodeExec.startedAt)}</span>
                    <span>Attempt {nodeExec.attempt}</span>
                    {nodeExec.reusedFromId ? <Badge tone="info">reused from checkpoint</Badge> : null}
                    {nodeExec.errorKind ? <Badge tone="danger">{nodeExec.errorKind}</Badge> : null}
                  </div>
                  {nodeExec.errorMessage ? (
                    <p className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">{nodeExec.errorMessage}</p>
                  ) : null}
                  <div className="grid gap-3 xl:grid-cols-2">
                    <div>
                      <p className="mb-1 text-xs font-medium text-muted">Input</p>
                      <CodeBlock value={nodeExec.input ?? null} className="max-h-96" />
                    </div>
                    <div>
                      <p className="mb-1 text-xs font-medium text-muted">Output</p>
                      <CodeBlock value={nodeExec.output ?? null} className="max-h-96" />
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        ) : null}
        {tab === 'logs' ? (
          <div className="max-h-[520px] overflow-y-auto p-2 font-mono text-[11px] leading-relaxed" role="log">
            {logs.data?.map((l) => (
              <div key={l.id} className="flex gap-3 px-2 py-0.5 hover:bg-surface-2">
                <span className="shrink-0 text-faint">{new Date(l.timestamp).toLocaleTimeString()}</span>
                <span
                  className={`w-10 shrink-0 uppercase ${l.level === 'error' ? 'text-danger' : l.level === 'warn' ? 'text-warning' : 'text-info'}`}
                >
                  {l.level}
                </span>
                <span className="w-24 shrink-0 truncate text-muted">{l.nodeId ?? '—'}</span>
                <span className="min-w-0 break-words">{l.message}</span>
              </div>
            ))}
          </div>
        ) : null}
        {tab === 'usage' ? (
          <div className="p-4">
            {detail.usage.length === 0 ? (
              <p className="text-sm text-muted">No provider usage recorded.</p>
            ) : (
              <table className="w-full text-xs">
                <thead className="text-left text-muted">
                  <tr>
                    <th className="py-1.5 font-medium">Node</th>
                    <th className="py-1.5 font-medium">Provider</th>
                    <th className="py-1.5 font-medium">Operation</th>
                    <th className="py-1.5 font-medium">Tokens in/out</th>
                    <th className="py-1.5 font-medium">Characters</th>
                    <th className="py-1.5 font-medium">Generated s</th>
                    <th className="py-1.5 font-medium">Est. cost</th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {detail.usage.map((u) => (
                    <tr key={u.id} className="border-t border-line">
                      <td className="py-1.5">{u.nodeId}</td>
                      <td className="py-1.5">
                        {u.provider} {u.isDemo ? <Badge tone="waiting">simulated</Badge> : null}
                      </td>
                      <td className="py-1.5">{u.operation}</td>
                      <td className="py-1.5">
                        {u.inputTokens !== null ? `${formatNumber(u.inputTokens)} / ${formatNumber(u.outputTokens)}` : '—'}
                      </td>
                      <td className="py-1.5">{u.characters ?? '—'}</td>
                      <td className="py-1.5">{u.generatedSeconds ?? '—'}</td>
                      <td className="py-1.5">{u.isDemo ? '—' : formatCost(u.estimatedCost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {realUsage.length ? (
              <p className="mt-3 text-xs text-faint">Costs are estimates from the admin-configured pricing table, not provider invoices.</p>
            ) : null}
          </div>
        ) : null}
        {tab === 'publish' ? (
          <div className="grid gap-4 p-4 lg:grid-cols-2">
            {detail.video ? (
              <div className="space-y-2">
                <video
                  src={apiUrl(`/api/videos/${detail.video.id}/preview`)}
                  controls
                  preload="metadata"
                  className="aspect-video w-full rounded-lg bg-black"
                  aria-label="Rendered video"
                />
                <Link to={`/videos/${detail.video.id}`} className="inline-flex items-center gap-1.5 text-sm text-accent hover:underline">
                  <Clapperboard className="h-4 w-4" /> {detail.video.title}
                </Link>
              </div>
            ) : (
              <p className="text-sm text-muted">No video was rendered in this execution.</p>
            )}
            <div className="space-y-2">
              {detail.uploads.length === 0 ? <p className="text-sm text-muted">No upload record.</p> : null}
              {detail.uploads.map((u) => (
                <div key={u.id} className="space-y-1.5 rounded-lg border border-line p-3 text-sm">
                  <PublicationBadge upload={u} />
                  <p className="text-xs text-muted">
                    {u.isSimulated
                      ? `Simulated id ${u.youtubeVideoId ?? '—'} (demo — not on YouTube)`
                      : u.youtubeVideoId
                        ? `YouTube id ${u.youtubeVideoId}`
                        : 'No YouTube id yet'}{' '}
                    · privacy {u.privacyStatus} · {formatNumber(u.bytesUploaded)} / {formatNumber(u.totalBytes)} bytes · attempts{' '}
                    {u.attempts}
                  </p>
                  {u.errorMessage ? <p className="text-xs text-danger">{u.errorMessage}</p> : null}
                  {u.youtubeUrl && !u.isSimulated ? (
                    <a
                      href={u.youtubeUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
                    >
                      Open on YouTube <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </Card>

      <ConfirmDialog
        open={confirmRetry}
        onOpenChange={setConfirmRetry}
        title="Retry this execution?"
        description={
          detail.isDemo
            ? 'Successful nodes are reused from their checkpoints; the failed node and everything after it run again (demo mode, no external calls).'
            : 'Successful nodes are reused from their checkpoints; the failed node and everything after it run again. In real mode this can consume paid API credits and upload to YouTube.'
        }
        confirmLabel="Retry"
        loading={retry.isPending}
        onConfirm={() => {
          setConfirmRetry(false);
          retry.mutate();
        }}
      />
    </div>
  );
}

export default function ExecutionDetail() {
  const { id } = useParams();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['execution', id],
    queryFn: () => api.get<Detail>(`/executions/${id}`),
    refetchInterval: (q) => (q.state.data && !TERMINAL_EXECUTION_STATUSES.includes(q.state.data.status) ? 4000 : false),
  });
  usePageTitle(data ? `Execution · ${data.workflow.name}` : 'Execution', [{ label: 'Executions', to: '/executions' }]);
  if (isLoading) return <LoadingBlock />;
  if (error || !data) return <ErrorBlock error={error ?? new Error('Not found')} onRetry={() => void refetch()} />;
  return (
    <ReactFlowProvider>
      <Inner detail={data} />
    </ReactFlowProvider>
  );
}
