import { useQuery } from '@tanstack/react-query';
import { getNodeDefinition } from '@studio/node-registry';
import { ChevronDown, ChevronUp, ExternalLink } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ExecutionStatusBadge, NodeStatusBadge } from '../components/status';
import { Badge, Button, CodeBlock, Tabs } from '../components/ui/primitives';
import { api } from '../lib/api';
import { cn, formatDuration, relativeTime } from '../lib/format';
import type { ExecutionDetail, ExecutionLog, Execution } from '../lib/types';
import { useEditor } from './store';

type Tab = 'output' | 'logs' | 'history' | 'validation';

export function ExecutionPanel({
  workflowId,
  executionId,
  liveLogs,
  selectedNodeId,
  open,
  onToggle,
  onSelectExecution,
}: {
  workflowId: string;
  executionId: string | null;
  liveLogs: ExecutionLog[];
  selectedNodeId: string | null;
  open: boolean;
  onToggle: () => void;
  onSelectExecution: (id: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('output');
  const issues = useEditor((s) => s.issues);
  const exec = useQuery({
    queryKey: ['execution', executionId],
    queryFn: () => api.get<ExecutionDetail>(`/executions/${executionId}`),
    enabled: Boolean(executionId),
    refetchInterval: (q) => (q.state.data && ['QUEUED', 'RUNNING', 'WAITING_FOR_PROVIDER'].includes(q.state.data.status) ? 3000 : false),
  });
  const logs = useQuery({
    queryKey: ['execution-logs', executionId],
    queryFn: () => api.get<{ items: ExecutionLog[] }>(`/executions/${executionId}/logs`).then((r) => r.items),
    enabled: Boolean(executionId),
  });
  const history = useQuery({
    queryKey: ['workflow-executions', workflowId],
    queryFn: () => api.get<{ items: Execution[] }>(`/workflows/${workflowId}/executions`).then((r) => r.items),
    enabled: open && tab === 'history',
  });

  const allLogs = useMemo(() => {
    const seen = new Set<string>();
    const merged = [...(logs.data ?? []), ...liveLogs].filter((l) => {
      const k = `${l.timestamp}|${l.nodeId}|${l.message}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }, [logs.data, liveLogs]);

  const logEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tab === 'logs') logEnd.current?.scrollIntoView({ block: 'end' });
  }, [allLogs.length, tab]);

  const nodeExec = exec.data?.nodes.find((n) => n.nodeId === selectedNodeId);
  const errorCount = issues.filter((i) => i.severity === 'error').length;

  return (
    <div className="flex h-full flex-col bg-surface">
      <div className="flex items-center gap-3 border-b border-line pr-2">
        <Tabs<Tab>
          value={tab}
          onChange={(t) => {
            setTab(t);
            if (!open) onToggle();
          }}
          className="flex-1 border-0 px-2"
          tabs={[
            { value: 'output', label: 'Execution' },
            { value: 'logs', label: `Logs${allLogs.length ? ` (${allLogs.length})` : ''}` },
            { value: 'history', label: 'History' },
            {
              value: 'validation',
              label: <span className={errorCount ? 'text-danger' : undefined}>Validation{issues.length ? ` (${issues.length})` : ''}</span>,
            },
          ]}
        />
        {exec.data ? (
          <span className="flex items-center gap-2 text-xs text-muted">
            <ExecutionStatusBadge status={exec.data.status} />
            {exec.data.isDemo ? <Badge tone="waiting">demo</Badge> : null}
            <Link to={`/executions/${exec.data.id}`} className="flex items-center gap-1 hover:text-fg">
              Details <ExternalLink className="h-3 w-3" />
            </Link>
          </span>
        ) : null}
        <Button size="icon-sm" variant="ghost" onClick={onToggle} aria-label={open ? 'Collapse panel' : 'Expand panel'}>
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
        </Button>
      </div>
      {open ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tab === 'output' ? (
            !executionId ? (
              <p className="p-4 text-sm text-muted">Run the workflow to see node inputs and outputs here.</p>
            ) : (
              <div className="grid h-full grid-cols-[240px_1fr]">
                <ul className="overflow-y-auto border-r border-line py-1">
                  {exec.data?.nodes.map((n) => (
                    <li key={n.id}>
                      <button
                        type="button"
                        onClick={() => useEditor.setState((s) => ({ nodes: s.nodes.map((x) => ({ ...x, selected: x.id === n.nodeId })) }))}
                        className={cn(
                          'flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs hover:bg-surface-2',
                          n.nodeId === selectedNodeId && 'bg-surface-2',
                        )}
                      >
                        <span className="truncate">
                          {getNodeDefinition(n.nodeType)?.displayName ?? n.nodeType} <span className="text-faint">· {n.nodeId}</span>
                        </span>
                        <NodeStatusBadge status={n.status} />
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="min-w-0 space-y-3 overflow-y-auto p-3">
                  {!nodeExec ? (
                    <p className="text-sm text-muted">Select a node to inspect its input and output.</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
                        <NodeStatusBadge status={nodeExec.status} />
                        <span>Duration {formatDuration(nodeExec.durationMs)}</span>
                        <span>Attempt {nodeExec.attempt}</span>
                        {nodeExec.reusedFromId ? <Badge tone="info">reused from checkpoint</Badge> : null}
                        {nodeExec.errorKind ? <Badge tone="danger">{nodeExec.errorKind}</Badge> : null}
                      </div>
                      {nodeExec.errorMessage ? (
                        <p className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{nodeExec.errorMessage}</p>
                      ) : null}
                      <div className="grid gap-3 xl:grid-cols-2">
                        <div>
                          <p className="mb-1 text-xs font-medium text-muted">Input</p>
                          <CodeBlock value={nodeExec.input ?? null} className="max-h-64" />
                        </div>
                        <div>
                          <p className="mb-1 text-xs font-medium text-muted">Output</p>
                          <CodeBlock value={nodeExec.output ?? null} className="max-h-64" />
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )
          ) : null}
          {tab === 'logs' ? (
            <div className="p-2 font-mono text-[11px] leading-relaxed" role="log" aria-live="polite">
              {!allLogs.length ? <p className="p-2 font-sans text-sm text-muted">No logs yet.</p> : null}
              {allLogs.map((l, i) => (
                <div key={i} className="flex gap-3 px-2 py-0.5 hover:bg-surface-2">
                  <span className="shrink-0 text-faint">{new Date(l.timestamp).toLocaleTimeString()}</span>
                  <span
                    className={cn(
                      'w-10 shrink-0 uppercase',
                      l.level === 'error'
                        ? 'text-danger'
                        : l.level === 'warn'
                          ? 'text-warning'
                          : l.level === 'debug'
                            ? 'text-faint'
                            : 'text-info',
                    )}
                  >
                    {l.level}
                  </span>
                  <span className="w-24 shrink-0 truncate text-muted">{l.nodeId ?? '—'}</span>
                  <span className="min-w-0 break-words text-fg">{l.message}</span>
                </div>
              ))}
              <div ref={logEnd} />
            </div>
          ) : null}
          {tab === 'history' ? (
            <table className="w-full text-xs">
              <tbody>
                {history.data?.map((e) => (
                  <tr
                    key={e.id}
                    className={cn('cursor-pointer border-b border-line hover:bg-surface-2', e.id === executionId && 'bg-surface-2')}
                    onClick={() => onSelectExecution(e.id)}
                  >
                    <td className="px-3 py-2">
                      <ExecutionStatusBadge status={e.status} />
                    </td>
                    <td className="px-2 py-2 text-muted">{e.triggerType.toLowerCase()}</td>
                    <td className="px-2 py-2 tabular-nums text-muted">{formatDuration(e.duration)}</td>
                    <td className="px-2 py-2 text-danger">{e.errorMessage}</td>
                    <td className="px-3 py-2 text-right text-muted">
                      {e.isDemo ? (
                        <Badge tone="waiting" className="mr-2">
                          demo
                        </Badge>
                      ) : null}
                      {relativeTime(e.createdAt)}
                    </td>
                  </tr>
                ))}
                {history.data && !history.data.length ? (
                  <tr>
                    <td className="p-4 text-sm text-muted">No executions yet.</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          ) : null}
          {tab === 'validation' ? (
            <ul className="space-y-1 p-3">
              {!issues.length ? <li className="text-sm text-muted">No issues. Click Validate to check the current draft.</li> : null}
              {issues.map((i, k) => (
                <li key={k}>
                  <button
                    type="button"
                    disabled={!i.nodeId}
                    onClick={() =>
                      i.nodeId && useEditor.setState((s) => ({ nodes: s.nodes.map((x) => ({ ...x, selected: x.id === i.nodeId })) }))
                    }
                    className={cn(
                      'w-full rounded-lg px-3 py-2 text-left text-xs',
                      i.severity === 'error' ? 'bg-danger/10 text-danger' : 'bg-warning/10 text-warning',
                    )}
                  >
                    <span className="font-medium uppercase">{i.severity}</span>{' '}
                    {i.nodeId ? <span className="font-mono">[{i.nodeId}]</span> : null} {i.message}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
