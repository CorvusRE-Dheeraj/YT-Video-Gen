import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BUILT_IN_PROMPT_VARIABLES, extractVariables } from '@studio/shared';
import { ArrowDown, ArrowUp, Eye, Plus, Save, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ErrorBlock,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Switch,
  Textarea,
} from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { api, errorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { PromptTemplateDetail } from '../lib/types';
import { usePageTitle } from '../stores/header';

interface TopicDraft {
  topic: string;
  status: 'ACTIVE' | 'DISABLED';
  usageCount?: number;
  lastUsedAt?: string | null;
}

interface Draft {
  name: string;
  description: string;
  category: string;
  content: string;
  variables: Record<string, string>;
  topics: TopicDraft[];
}

const EMPTY: Draft = {
  name: '',
  description: '',
  category: 'general',
  content: 'Create a {{video_duration}}-second video about "{{topic}}" for {{target_audience}}. ',
  variables: {},
  topics: [],
};

export default function PromptEditor() {
  const { id } = useParams();
  const isNew = id === 'new';
  const canEdit = useCan('EDITOR');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data, isLoading, error } = useQuery({
    queryKey: ['prompt', id],
    queryFn: () => api.get<PromptTemplateDetail>(`/prompts/${id}`),
    enabled: !isNew,
  });
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [newTopic, setNewTopic] = useState('');
  const [bulk, setBulk] = useState('');
  const [preview, setPreview] = useState<{ text: string; missing: string[]; nextTopic: string | null } | null>(null);
  usePageTitle(isNew ? 'New template' : (data?.name ?? 'Template'), [{ label: 'Prompt Templates', to: '/prompts' }]);

  useEffect(() => {
    if (data) {
      setDraft({
        name: data.name,
        description: data.description ?? '',
        category: data.category,
        content: data.content,
        variables: data.variables ?? {},
        topics: data.topics.map((t) => ({ topic: t.topic, status: t.status, usageCount: t.usageCount, lastUsedAt: t.lastUsedAt })),
      });
    }
  }, [data]);

  const used = useMemo(() => extractVariables(draft.content), [draft.content]);
  const custom = used.filter((v) => !(BUILT_IN_PROMPT_VARIABLES as readonly string[]).includes(v));

  const save = useMutation({
    mutationFn: () => {
      const body = {
        ...draft,
        description: draft.description || null,
        topics: draft.topics.map((t) => ({ topic: t.topic, status: t.status })),
      };
      return isNew ? api.post<PromptTemplateDetail>('/prompts', body) : api.put<PromptTemplateDetail>(`/prompts/${id}`, body);
    },
    onSuccess: (p) => {
      toast.success('Template saved');
      void qc.invalidateQueries({ queryKey: ['prompts'] });
      void qc.invalidateQueries({ queryKey: ['prompt', p.id] });
      if (isNew) void navigate(`/prompts/${p.id}`, { replace: true });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const runPreview = useMutation({
    mutationFn: () => api.post<{ text: string; missing: string[]; nextTopic: string | null }>(`/prompts/${id}/preview`, {}),
    onSuccess: setPreview,
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (!isNew && isLoading) return <LoadingBlock />;
  if (!isNew && (error || !data)) return <ErrorBlock error={error ?? new Error('Not found')} />;

  const addTopics = (lines: string[]) => {
    const existing = new Set(draft.topics.map((t) => t.topic));
    const fresh = lines.map((l) => l.trim()).filter((l) => l && l.length <= 300 && !existing.has(l));
    setDraft({ ...draft, topics: [...draft.topics, ...[...new Set(fresh)].map((topic) => ({ topic, status: 'ACTIVE' as const }))] });
  };
  const move = (i: number, d: -1 | 1) => {
    const t = [...draft.topics];
    const j = i + d;
    if (j < 0 || j >= t.length) return;
    [t[i], t[j]] = [t[j]!, t[i]!];
    setDraft({ ...draft, topics: t });
  };

  return (
    <div className="mx-auto max-w-[1400px] p-6">
      <PageHeader
        title={isNew ? 'New prompt template' : draft.name || 'Template'}
        description={
          !isNew && data
            ? `Version ${data.version} · updated ${formatDateTime(data.updatedAt)}`
            : 'Variables in {{double braces}} are filled at run time.'
        }
        actions={
          canEdit ? (
            <>
              {!isNew ? (
                <Button onClick={() => runPreview.mutate()} loading={runPreview.isPending}>
                  <Eye className="h-4 w-4" /> Preview (saved version)
                </Button>
              ) : null}
              <Button
                variant="primary"
                onClick={() => save.mutate()}
                loading={save.isPending}
                disabled={!draft.name.trim() || !draft.content.trim()}
              >
                <Save className="h-4 w-4" /> Save
              </Button>
            </>
          ) : null
        }
      />
      <fieldset disabled={!canEdit} className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card className="space-y-4 p-4">
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Name" htmlFor="p-name">
                <Input id="p-name" value={draft.name} maxLength={120} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </Field>
              <Field label="Category" htmlFor="p-cat">
                <Input
                  id="p-cat"
                  value={draft.category}
                  maxLength={60}
                  onChange={(e) => setDraft({ ...draft, category: e.target.value })}
                />
              </Field>
            </div>
            <Field label="Description" htmlFor="p-desc">
              <Input
                id="p-desc"
                value={draft.description}
                maxLength={1000}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </Field>
            <Field
              label="Prompt"
              htmlFor="p-content"
              help={
                <>
                  Built-in variables:{' '}
                  {BUILT_IN_PROMPT_VARIABLES.map((v) => (
                    <code key={v} className="mr-1 font-mono">{`{{${v}}}`}</code>
                  ))}
                </>
              }
            >
              <Textarea
                id="p-content"
                value={draft.content}
                maxLength={10000}
                className="min-h-[220px] font-mono text-xs"
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
              />
            </Field>
            {used.length ? (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted">Detected:</span>
                {used.map((v) => (
                  <Badge key={v} tone={(BUILT_IN_PROMPT_VARIABLES as readonly string[]).includes(v) ? 'info' : 'accent'}>
                    {v}
                  </Badge>
                ))}
              </div>
            ) : null}
          </Card>

          <Card>
            <CardHeader
              title="Default variable values"
              description="Used when the Prompt node and brand settings leave them empty. Custom variables must have a value."
            />
            <div className="space-y-2 p-4">
              {[...new Set([...custom, ...Object.keys(draft.variables)])].map((k) => (
                <div key={k} className="flex items-center gap-2">
                  <code className="w-44 shrink-0 truncate font-mono text-xs text-muted">{`{{${k}}}`}</code>
                  <Input
                    value={draft.variables[k] ?? ''}
                    aria-label={`Value for ${k}`}
                    onChange={(e) => setDraft({ ...draft, variables: { ...draft.variables, [k]: e.target.value } })}
                  />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Remove ${k}`}
                    onClick={() => {
                      const v = { ...draft.variables };
                      delete v[k];
                      setDraft({ ...draft, variables: v });
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
              <div className="flex flex-wrap gap-1.5 pt-1">
                {['target_audience', 'tone', 'call_to_action', 'brand_name']
                  .filter((k) => !(k in draft.variables))
                  .map((k) => (
                    <Button
                      key={k}
                      size="sm"
                      variant="ghost"
                      onClick={() => setDraft({ ...draft, variables: { ...draft.variables, [k]: '' } })}
                    >
                      <Plus className="h-3 w-3" /> {k}
                    </Button>
                  ))}
              </div>
            </div>
          </Card>

          {preview ? (
            <Card>
              <CardHeader
                title="Preview"
                description={
                  preview.nextTopic ? `Next topic in rotation: ${preview.nextTopic}` : 'No active topics — the Prompt node topic is used.'
                }
              />
              <pre className="whitespace-pre-wrap p-4 text-sm leading-relaxed">{preview.text}</pre>
              {preview.missing.length ? (
                <p className="border-t border-line px-4 py-2 text-xs text-danger">Missing values: {preview.missing.join(', ')}</p>
              ) : null}
            </Card>
          ) : null}
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader
              title={`Topics (${draft.topics.length})`}
              description="Rotated sequentially (least recently used first) or randomly per run."
            />
            <div className="space-y-3 p-4">
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  addTopics([newTopic]);
                  setNewTopic('');
                }}
              >
                <Input
                  value={newTopic}
                  placeholder="Add a topic"
                  aria-label="New topic"
                  maxLength={300}
                  onChange={(e) => setNewTopic(e.target.value)}
                />
                <Button type="submit" disabled={!newTopic.trim()}>
                  Add
                </Button>
              </form>
              <details className="text-xs">
                <summary className="cursor-pointer text-muted">Bulk add (one per line)</summary>
                <Textarea value={bulk} onChange={(e) => setBulk(e.target.value)} className="mt-2" />
                <Button
                  size="sm"
                  className="mt-2"
                  onClick={() => {
                    addTopics(bulk.split(/\r?\n/));
                    setBulk('');
                  }}
                >
                  Add all
                </Button>
              </details>
              <ul className="max-h-[480px] space-y-1 overflow-y-auto">
                {draft.topics.map((t, i) => (
                  <li key={t.topic} className="flex items-center gap-2 rounded-lg border border-line px-2 py-1.5">
                    <Switch
                      checked={t.status === 'ACTIVE'}
                      onCheckedChange={(v) =>
                        setDraft({
                          ...draft,
                          topics: draft.topics.map((x, k) => (k === i ? { ...x, status: v ? 'ACTIVE' : 'DISABLED' } : x)),
                        })
                      }
                      label={undefined}
                    />
                    <span
                      className={`min-w-0 flex-1 truncate text-xs ${t.status === 'DISABLED' ? 'text-faint line-through' : ''}`}
                      title={t.topic}
                    >
                      {t.topic}
                    </span>
                    {t.usageCount ? <span className="text-[10px] text-faint">{t.usageCount}×</span> : null}
                    <Button size="icon-sm" variant="ghost" onClick={() => move(i, -1)} aria-label="Move up">
                      <ArrowUp className="h-3 w-3" />
                    </Button>
                    <Button size="icon-sm" variant="ghost" onClick={() => move(i, 1)} aria-label="Move down">
                      <ArrowDown className="h-3 w-3" />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => setDraft({ ...draft, topics: draft.topics.filter((_, k) => k !== i) })}
                      aria-label={`Remove ${t.topic}`}
                    >
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          </Card>
          {!isNew && data?.versions.length ? (
            <Card>
              <CardHeader title="Version history" />
              <ul className="max-h-72 divide-y divide-line overflow-y-auto">
                {data.versions.map((v) => (
                  <li key={v.id} className="flex items-center justify-between gap-2 px-4 py-2 text-xs">
                    <span>
                      v{v.version} · {v.name}
                    </span>
                    <span className="flex items-center gap-2 text-faint">
                      {formatDateTime(v.createdAt)}
                      <Button size="sm" variant="ghost" onClick={() => setDraft({ ...draft, content: v.content })}>
                        Restore text
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </div>
      </fieldset>
    </div>
  );
}
