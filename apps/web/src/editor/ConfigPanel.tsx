import { CATEGORY_LABELS, getNodeDefinition, parseNodeConfig, type NodeCategory, type NodeField } from '@studio/node-registry';
import { BookOpen, Copy, ExternalLink, KeyRound, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { CATEGORY_COLORS, NodeIcon } from '../components/node-icon';
import { Badge, Button, CodeBlock, Field, Input, Select, Switch, Tabs, Textarea } from '../components/ui/primitives';
import { useCredentials, useMediaAssets, usePromptTemplates } from '../hooks/queries';
import { cn, formatDuration } from '../lib/format';
import type { NodeExecution } from '../lib/types';
import { useEditor, type StudioNode } from './store';
import { nodeDisplayStatus, STATUS_META } from './StudioNodeView';

function JsonField({ value, onChange, id }: { value: unknown; onChange: (v: unknown) => void; id: string }) {
  const [text, setText] = useState(() => JSON.stringify(value ?? {}, null, 2));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(JSON.stringify(value ?? {}, null, 2));
    // Only resync when the node changes, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  return (
    <>
      <Textarea
        id={id}
        value={text}
        spellCheck={false}
        className="min-h-[110px] font-mono text-xs"
        onChange={(e) => {
          setText(e.target.value);
          try {
            const parsed = JSON.parse(e.target.value || '{}') as unknown;
            setError(null);
            onChange(parsed);
          } catch {
            setError('Invalid JSON');
          }
        }}
      />
      {error ? <p className="text-xs text-danger">{error}</p> : null}
    </>
  );
}

function FieldInput({
  field,
  value,
  onChange,
  nodeId,
}: {
  field: NodeField;
  value: unknown;
  onChange: (v: unknown) => void;
  nodeId: string;
}) {
  const id = `f-${nodeId}-${field.key}`;
  const prompts = usePromptTemplates();
  const media = useMediaAssets(field.mediaKind === 'audio' ? 'AUDIO' : field.mediaKind === 'image' ? 'IMAGE' : undefined);
  switch (field.type) {
    case 'textarea':
      return (
        <Textarea
          id={id}
          value={String(value ?? '')}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder}
          className="min-h-[90px]"
        />
      );
    case 'number':
      return (
        <Input
          id={id}
          type="number"
          value={value === null || value === undefined ? '' : String(value)}
          min={field.min}
          max={field.max}
          step={field.step ?? 1}
          onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
        />
      );
    case 'select':
      return (
        <Select id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
          {field.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
      );
    case 'boolean':
      return <Switch id={id} checked={Boolean(value)} onCheckedChange={onChange} />;
    case 'timezone':
      return (
        <>
          <Input
            id={id}
            list={`${id}-list`}
            value={String(value ?? '')}
            onChange={(e) => onChange(e.target.value)}
            placeholder="Europe/London"
          />
          <datalist id={`${id}-list`}>
            {field.options?.map((o) => (
              <option key={o.value} value={o.value} />
            ))}
          </datalist>
        </>
      );
    case 'cron':
      return (
        <Input
          id={id}
          value={String(value ?? '')}
          onChange={(e) => onChange(e.target.value)}
          className="font-mono"
          placeholder="0 */6 * * *"
        />
      );
    case 'datetime':
      return (
        <Input
          id={id}
          value={String(value ?? '')}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
          placeholder="2026-12-31T09:00:00Z"
        />
      );
    case 'color':
      return (
        <div className="flex items-center gap-2">
          <input
            type="color"
            aria-label={field.label}
            value={String(value ?? '#ffffff')}
            onChange={(e) => onChange(e.target.value)}
            className="h-9 w-12 cursor-pointer rounded border border-line bg-surface-2"
          />
          <Input id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} className="font-mono" />
        </div>
      );
    case 'json':
      return <JsonField id={id} value={value} onChange={onChange} />;
    case 'tags':
      return (
        <Input
          id={id}
          value={Array.isArray(value) ? value.join(', ') : String(value ?? '')}
          onChange={(e) =>
            onChange(
              e.target.value
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean),
            )
          }
          placeholder="comma, separated"
        />
      );
    case 'prompt-template':
      return (
        <div className="space-y-1">
          <Select id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value || null)}>
            <option value="">— None (use the prompt below) —</option>
            {prompts.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          {value ? (
            <Link to={`/prompts/${String(value)}`} className="text-xs text-accent hover:underline">
              Edit template
            </Link>
          ) : null}
        </div>
      );
    case 'media-asset':
      return (
        <Select id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value || null)}>
          <option value="">— None —</option>
          {media.data?.map((m) => (
            <option key={m.id} value={m.id}>
              {m.originalName ?? m.id} ({m.license})
            </option>
          ))}
        </Select>
      );
    default:
      return (
        <Input
          id={id}
          value={String(value ?? '')}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder}
          className={field.templated ? 'font-mono text-xs' : undefined}
        />
      );
  }
}

function visible(field: NodeField, config: Record<string, unknown>) {
  if (!field.showIf) return true;
  return field.showIf.equals.includes(config[field.showIf.key] as string | number | boolean);
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-faint">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

type PanelTab = 'parameters' | 'settings' | 'output';

export function ConfigPanel({
  node,
  readOnly,
  demoMode,
  nodeExecution,
  onClose,
}: {
  node: StudioNode;
  readOnly: boolean;
  demoMode: boolean;
  nodeExecution?: NodeExecution | null;
  onClose: () => void;
}) {
  const def = getNodeDefinition(node.type ?? '');
  const update = useEditor((s) => s.updateNodeData);
  const rename = useEditor((s) => s.renameNodeId);
  const deleteSelected = useEditor((s) => s.deleteSelected);
  const duplicateSelected = useEditor((s) => s.duplicateSelected);
  const run = useEditor((s) => s.runStates[node.id]);
  const executionActive = useEditor((s) => s.executionActive);
  const executionId = useEditor((s) => s.activeExecutionId);
  const allIssues = useEditor((s) => s.issues);
  const issues = useMemo(() => allIssues.filter((i) => i.nodeId === node.id), [allIssues, node.id]);
  const credentialProviders = def?.credential?.providers ?? [];
  const creds = useCredentials();
  const [tab, setTab] = useState<PanelTab>('parameters');
  const [idDraft, setIdDraft] = useState(node.id);
  useEffect(() => setIdDraft(node.id), [node.id]);

  const config = node.data.config;
  const parsed = useMemo(() => (def ? parseNodeConfig(def.type, config) : null), [def, config]);
  const fieldErrors = useMemo(() => {
    const out: Record<string, string> = {};
    if (parsed && !parsed.success) for (const i of parsed.issues) out[String(i.path[0] ?? '')] = i.message;
    return out;
  }, [parsed]);

  if (!def) {
    return <div className="p-4 text-sm text-danger">Unknown node type “{node.type}”. Remove it or update the application.</div>;
  }
  const fields = def.fields.filter((f) => visible(f, config));
  const main = fields.filter((f) => f.group !== 'advanced');
  const advanced = fields.filter((f) => f.group === 'advanced');
  const matchingCreds = (creds.data ?? []).filter((c) => credentialProviders.includes(c.provider as never));
  const color = CATEGORY_COLORS[def.category as NodeCategory];
  const status = nodeDisplayStatus(node.type, run, executionActive);
  const meta = STATUS_META[status];
  const StatusGlyph = meta.icon;
  const hasOutput = Boolean(nodeExecution);
  const activeTab: PanelTab = tab === 'output' && !hasOutput ? 'parameters' : tab;

  const setConfig = (key: string, v: unknown) => update(node.id, { config: { ...config, [key]: v } }, key);

  const renderField = (f: NodeField) => (
    <Field key={f.key} label={f.label} htmlFor={`f-${node.id}-${f.key}`} help={f.help} error={fieldErrors[f.key]}>
      <div>
        <FieldInput field={f} value={config[f.key]} onChange={(v) => setConfig(f.key, v)} nodeId={node.id} />
        {node.type === 'trigger.webhook' && f.key === 'token' && !readOnly ? (
          <Button
            size="sm"
            variant="ghost"
            className="mt-1"
            onClick={() => {
              const b = new Uint8Array(24);
              crypto.getRandomValues(b);
              setConfig('token', Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" /> Generate new token
          </Button>
        ) : null}
      </div>
    </Field>
  );

  return (
    <div className="flex h-full flex-col" aria-label={`${def.displayName} configuration`}>
      {/* Header */}
      <div className="border-b border-line px-4 pb-0 pt-4">
        <div className="flex items-start gap-3">
          <div
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
            style={{ background: `color-mix(in srgb, ${color} 16%, transparent)`, color }}
          >
            <NodeIcon name={def.icon} className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold leading-snug">{node.data.label || def.displayName}</h2>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted">
              <span>{def.displayName}</span>
              <span className="text-faint">·</span>
              <span style={{ color }}>{CATEGORY_LABELS[def.category as NodeCategory]}</span>
              <span className="text-faint">·</span>
              <span className="font-mono text-[11px] text-faint">{node.id}</span>
            </p>
          </div>
          <Button size="icon-sm" variant="ghost" onClick={onClose} aria-label="Close configuration">
            <X className="h-4 w-4" />
          </Button>
        </div>
        <p className="mt-2.5 text-[13px] leading-relaxed text-muted">{def.description}</p>

        {status !== 'IDLE' ? (
          <div
            className="mt-3 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
            style={{
              borderColor: `color-mix(in srgb, ${meta.color} 35%, transparent)`,
              background: `color-mix(in srgb, ${meta.color} 8%, transparent)`,
            }}
          >
            <span className="flex items-center gap-1.5 font-medium" style={{ color: meta.color }}>
              {StatusGlyph ? <StatusGlyph className={cn('h-3.5 w-3.5', status === 'RUNNING' && 'animate-spin')} aria-hidden /> : null}
              {meta.label}
            </span>
            <span className="flex items-center gap-3 tabular-nums text-muted">
              {run?.durationMs !== null && run?.durationMs !== undefined ? <span>{formatDuration(run.durationMs)}</span> : null}
              {nodeExecution && nodeExecution.attempt > 1 ? <span>attempt {nodeExecution.attempt}</span> : null}
              {status === 'APPROVAL' && executionId ? (
                <Link to={`/executions/${executionId}`} className="font-semibold text-warning hover:underline">
                  Review
                </Link>
              ) : null}
            </span>
          </div>
        ) : null}

        <Tabs<PanelTab>
          value={activeTab}
          onChange={setTab}
          className="mt-3 border-0"
          tabs={[
            { value: 'parameters', label: 'Parameters' },
            { value: 'settings', label: `Settings${advanced.length ? ` (${advanced.length})` : ''}` },
            ...(hasOutput ? [{ value: 'output' as const, label: 'Output' }] : []),
          ]}
        />
      </div>

      <div className="flex-1 space-y-6 overflow-y-auto px-4 py-5">
        {issues.length ? (
          <ul className="space-y-1.5" aria-label="Validation issues">
            {issues.map((i, k) => (
              <li
                key={k}
                className={cn(
                  'rounded-lg border px-3 py-2 text-xs leading-relaxed',
                  i.severity === 'error' ? 'border-danger/25 bg-danger/10 text-danger' : 'border-warning/25 bg-warning/10 text-warning',
                )}
              >
                {i.message}
              </li>
            ))}
          </ul>
        ) : null}

        {activeTab === 'output' && nodeExecution ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span>Duration {formatDuration(nodeExecution.durationMs)}</span>
              <span className="text-faint">·</span>
              <span>Attempt {nodeExecution.attempt}</span>
              {nodeExecution.reusedFromId ? <Badge tone="info">reused from checkpoint</Badge> : null}
              {nodeExecution.errorKind ? <Badge tone="danger">{nodeExecution.errorKind}</Badge> : null}
            </div>
            {nodeExecution.errorMessage ? (
              <p className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{nodeExecution.errorMessage}</p>
            ) : null}
            <Section title="Output">
              <CodeBlock value={nodeExecution.output ?? null} className="max-h-80" />
            </Section>
            <Section title="Input">
              <CodeBlock value={nodeExecution.input ?? null} className="max-h-64" />
            </Section>
            <Link
              to={`/executions/${nodeExecution.executionId}`}
              className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
            >
              Open execution <ExternalLink className="h-3 w-3" />
            </Link>
          </div>
        ) : null}

        <fieldset disabled={readOnly} className={cn('space-y-6', activeTab === 'output' && 'hidden')}>
          {activeTab === 'parameters' ? (
            <>
              {def.credential ? (
                <Section title="Credential">
                  <Field
                    label={
                      <span className="flex items-center gap-1.5">
                        <KeyRound className="h-3.5 w-3.5" /> {def.credential.label}
                        {def.credential.requiredInRealMode ? (
                          <Badge tone={demoMode ? 'neutral' : 'warning'}>{demoMode ? 'optional in demo' : 'required'}</Badge>
                        ) : null}
                      </span>
                    }
                    htmlFor={`cred-${node.id}`}
                    help={
                      matchingCreds.length === 0 ? (
                        <span>
                          No matching credential.{' '}
                          <Link
                            to={credentialProviders.includes('youtube') ? '/integrations' : '/credentials'}
                            className="text-accent hover:underline"
                          >
                            Add one
                          </Link>
                          .
                        </span>
                      ) : undefined
                    }
                  >
                    <Select
                      id={`cred-${node.id}`}
                      value={node.data.credentialId ?? ''}
                      onChange={(e) => update(node.id, { credentialId: e.target.value || null })}
                    >
                      <option value="">— None —</option>
                      {matchingCreds.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.provider}) {c.lastTestOk === false ? '⚠' : ''}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </Section>
              ) : null}

              <Section title="Parameters">
                {main.length ? (
                  <div className="space-y-4">{main.map(renderField)}</div>
                ) : (
                  <p className="text-sm text-muted">This node has no parameters.</p>
                )}
                {node.type === 'trigger.webhook' ? (
                  <p className="rounded-lg bg-surface-2 px-3 py-2 font-mono text-[11px] text-muted">
                    POST /api/webhooks/{useEditor.getState().workflowId}/{node.id}
                    <br />
                    X-Studio-Webhook-Token: &lt;token&gt;
                  </p>
                ) : null}
                {main.some((f) => f.templated) ? (
                  <p className="flex gap-2 rounded-lg bg-surface-2 px-3 py-2 text-[11.5px] leading-relaxed text-muted">
                    <BookOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
                    <span>
                      Templated fields accept <span className="font-mono">{'{{content.title}}'}</span>,{' '}
                      <span className="font-mono">{'{{prompt.topic}}'}</span> or <span className="font-mono">{'{{nodeId.field}}'}</span>.
                      Expressions are plain lookups; code is never executed.
                    </span>
                  </p>
                ) : null}
              </Section>
            </>
          ) : null}

          {activeTab === 'settings' ? (
            <>
              <Section title="Node">
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Label" htmlFor={`label-${node.id}`}>
                    <Input
                      id={`label-${node.id}`}
                      value={node.data.label ?? ''}
                      placeholder={def.displayName}
                      maxLength={120}
                      onChange={(e) => update(node.id, { label: e.target.value }, 'label')}
                    />
                  </Field>
                  <Field label="Node id" htmlFor={`id-${node.id}`} help="Used in {{nodeId.field}} references">
                    <Input
                      id={`id-${node.id}`}
                      value={idDraft}
                      className="font-mono text-xs"
                      onChange={(e) => setIdDraft(e.target.value)}
                      onBlur={() => {
                        if (idDraft === node.id) return;
                        if (!rename(node.id, idDraft)) {
                          toast.error('Node id must be unique and contain only letters, digits, "_" or "-"');
                          setIdDraft(node.id);
                        }
                      }}
                    />
                  </Field>
                </div>
                <Switch
                  checked={Boolean(node.data.disabled)}
                  onCheckedChange={(v) => update(node.id, { disabled: v })}
                  label="Disable node (data passes through)"
                />
              </Section>

              {advanced.length ? (
                <Section title="Advanced">
                  <div className="space-y-4">{advanced.map(renderField)}</div>
                </Section>
              ) : null}

              <Section title="Notes">
                <Field label="Notes for your team" htmlFor={`notes-${node.id}`}>
                  <Textarea
                    id={`notes-${node.id}`}
                    value={node.data.notes ?? ''}
                    maxLength={2000}
                    className="min-h-[72px]"
                    onChange={(e) => update(node.id, { notes: e.target.value }, 'notes')}
                  />
                </Field>
              </Section>
            </>
          ) : null}
        </fieldset>
      </div>

      {!readOnly ? (
        <div className="flex justify-between gap-2 border-t border-line bg-surface px-4 py-3">
          <Button size="sm" variant="ghost" onClick={duplicateSelected}>
            <Copy className="h-3.5 w-3.5" /> Duplicate
          </Button>
          <Button size="sm" variant="danger" onClick={deleteSelected}>
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </Button>
        </div>
      ) : null}
    </div>
  );
}
