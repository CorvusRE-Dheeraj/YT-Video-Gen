import {
  CATEGORY_LABELS,
  GEMINI_FREE_TIER_MODELS,
  credentialSpecFor,
  getNodeDefinition,
  parseNodeConfig,
  type NodeCategory,
  type NodeField,
} from '@studio/node-registry';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Copy, ExternalLink, KeyRound, RefreshCw, Trash2, Volume2, X, Zap } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { LibrarySummaryLine, libraryWarnings, useMediaLibrary } from '../components/media-library';
import { CATEGORY_COLORS, NodeIcon } from '../components/node-icon';
import { LicenseBadge, PiperPreviewPanel, PiperStateBadge, usePiperStatus, usePiperVoices } from '../components/piper';
import { useCan } from '../hooks/auth';
import { api, errorMessage } from '../lib/api';
import { Badge, Button, CodeBlock, Field, Input, Select, Switch, Tabs, Textarea } from '../components/ui/primitives';
import { useCredentials, useMediaAssets, usePromptTemplates } from '../hooks/queries';
import { cn, formatDuration } from '../lib/format';
import type { IntegrationsResponse, NodeExecution } from '../lib/types';
import { useEditor, type StudioNode } from './store';
import { nodeDisplayStatus, statusMeta } from './StudioNodeView';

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

interface GeminiModelsResponse {
  ok: boolean;
  message?: string;
  freeTierModels: string[];
  discovery: {
    models: { id: string; displayName: string; freeTier: boolean; documented: boolean }[];
    fetchedAt: string;
    cached: boolean;
  } | null;
}

/** Cached model discovery for a Gemini credential (reads the server cache only; no Google request). */
function useGeminiModels(credentialId: string | null) {
  return useQuery({
    queryKey: ['gemini-models', credentialId],
    enabled: Boolean(credentialId),
    staleTime: 60_000,
    queryFn: () => api.post<GeminiModelsResponse>('/integrations/gemini/models', { credentialId, refresh: false }),
  });
}

/** Primary model: the documented options plus any other text model discovered for the selected key. */
function GeminiModelSelect({
  id,
  field,
  value,
  onChange,
  credentialId,
}: {
  id: string;
  field: NodeField;
  value: string;
  onChange: (v: unknown) => void;
  credentialId: string | null;
}) {
  const models = useGeminiModels(credentialId);
  const discovered = models.data?.discovery?.models ?? [];
  const documented = new Set((field.options ?? []).map((o) => o.value));
  const extra = discovered.filter((m) => !documented.has(m.id));
  const known = documented.has(value) || extra.some((m) => m.id === value);
  const unavailable = Boolean(models.data?.discovery) && Boolean(value) && !discovered.some((m) => m.id === value);
  return (
    <>
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        {field.options?.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
        {extra.map((m) => (
          <option key={m.id} value={m.id}>
            {m.displayName} ({m.id}){m.freeTier ? ' · free tier' : ' · free tier not verified'}
          </option>
        ))}
        {!known && value ? <option value={value}>{value}</option> : null}
      </Select>
      {unavailable ? (
        <p className="mt-1 text-xs text-warning">
          This model is not in the list for the selected API key. Runs will try it, then the fallbacks.
        </p>
      ) : null}
    </>
  );
}

/** Ordered fallback checklist. Only models with verified free-tier access can be chosen. */
function GeminiFallbackModels({
  id,
  value,
  onChange,
  primary,
  credentialId,
}: {
  id: string;
  value: unknown;
  onChange: (v: unknown) => void;
  primary: string;
  credentialId: string | null;
}) {
  const models = useGeminiModels(credentialId);
  const selected = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  const discovery = models.data?.discovery;
  const available = new Set((discovery?.models ?? []).map((m) => m.id));
  const order = [
    ...selected.filter((m) => GEMINI_FREE_TIER_MODELS.includes(m)),
    ...GEMINI_FREE_TIER_MODELS.filter((m) => !selected.includes(m)),
  ];
  return (
    <div id={id} role="group" className="space-y-1.5" data-testid="gemini-fallback-models">
      {order.map((m) => {
        const index = selected.indexOf(m);
        const isPrimary = m === primary;
        return (
          <label key={m} className={cn('flex items-center gap-2 text-sm', isPrimary && 'opacity-60')}>
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={index >= 0}
              disabled={isPrimary}
              onChange={(e) => onChange(e.target.checked ? [...selected, m] : selected.filter((x) => x !== m))}
            />
            <span className="w-4 text-right text-xs tabular-nums text-faint">{index >= 0 ? index + 1 : ''}</span>
            <span className="font-mono text-xs">{m}</span>
            {isPrimary ? (
              <Badge tone="neutral">primary</Badge>
            ) : discovery ? (
              available.has(m) ? (
                <Badge tone="success">available</Badge>
              ) : (
                <Badge tone="warning">not on this key</Badge>
              )
            ) : null}
          </label>
        );
      })}
      {selected.some((m) => !GEMINI_FREE_TIER_MODELS.includes(m)) ? (
        <p className="text-xs text-danger">
          Remove models without verified free-tier access: {selected.filter((m) => !GEMINI_FREE_TIER_MODELS.includes(m)).join(', ')}
        </p>
      ) : null}
    </div>
  );
}

/** Model discovery and the busy/fallback behaviour inside the Gemini node. */
function GeminiNodePanel({ credentialId, demoMode }: { credentialId: string | null; demoMode: boolean }) {
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const models = useGeminiModels(credentialId);
  const discover = useMutation({
    mutationFn: () => api.post<GeminiModelsResponse>('/integrations/gemini/models', { credentialId, refresh: true }),
    onSuccess: (r) => {
      if (r.ok) toast.success(`${r.discovery?.models.length ?? 0} Gemini text models are available to this key`);
      else toast.error(r.message ?? 'Could not list the models');
      qc.setQueryData(['gemini-models', credentialId], r.ok ? r : models.data);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const d = models.data?.discovery;
  return (
    <Section title="Gemini availability" aside={d ? <Badge tone="success">{d.models.length} models</Badge> : undefined}>
      <div className="space-y-2 text-xs leading-relaxed text-muted" data-testid="gemini-note">
        <p>
          When Gemini is busy (HTTP 503 &quot;high demand&quot;), rate limited (429) or unreachable, this node tries each fallback model
          once (&quot;Using fallback model&quot;). If none answers, the run keeps its place and retries after about 30 s, 60 s, 120 s and
          240 s (&quot;Retrying Gemini&quot;), then every few minutes (&quot;Waiting for provider&quot;) until the maximum waiting time. The
          wait is stored in the database, so it continues after a restart; the script is generated only once and nothing is uploaded twice.
        </p>
        <p>Fallbacks are limited to models listed as free of charge on Google&apos;s free tier, and only those your API key can use.</p>
        {credentialId ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!canEdit} loading={discover.isPending} onClick={() => discover.mutate()}>
              <RefreshCw className="h-3 w-3" /> Discover models
            </Button>
            <span>
              {d ? `Last checked ${new Date(d.fetchedAt).toLocaleString()}` : 'Not checked yet (runs check automatically).'}
              {demoMode ? ' Lists models from Google (free; no tokens used).' : ''}
            </span>
          </div>
        ) : (
          <p>Select a Gemini API key to see which models it can use.</p>
        )}
      </div>
    </Section>
  );
}

function FieldInput({
  field,
  value,
  onChange,
  nodeId,
  credentialId = null,
  config,
}: {
  field: NodeField;
  value: unknown;
  onChange: (v: unknown) => void;
  nodeId: string;
  credentialId?: string | null;
  config?: Record<string, unknown>;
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
    case 'piper-voice':
      return <PiperVoiceSelect id={id} value={String(value ?? '')} onChange={onChange} />;
    case 'gemini-model':
      return <GeminiModelSelect id={id} field={field} value={String(value ?? '')} onChange={onChange} credentialId={credentialId} />;
    case 'gemini-fallback-models':
      return (
        <GeminiFallbackModels
          id={id}
          value={value}
          onChange={onChange}
          primary={typeof config?.model === 'string' ? config.model : ''}
          credentialId={credentialId}
        />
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

/** Installed Piper voices; empty value = the server default voice. */
function PiperVoiceSelect({ id, value, onChange }: { id: string; value: string; onChange: (v: unknown) => void }) {
  const voices = usePiperVoices();
  const installed = (voices.data?.installed ?? []).filter((v) => v.status === 'ok');
  const missing = Boolean(value) && voices.data && !installed.some((v) => v.id === value);
  return (
    <>
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Default voice{voices.data ? ` (${voices.data.defaultVoice})` : ''}</option>
        {installed.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name} — {v.languageName} ({v.accent}), {v.quality}
            {v.licenseClass === 'non_commercial' ? ' · non-commercial' : v.licenseClass === 'unknown' ? ' · licence unclear' : ''}
          </option>
        ))}
        {missing ? <option value={value}>{value} (not installed)</option> : null}
      </Select>
      {missing ? (
        <p className="mt-1 text-xs text-danger">This voice is not installed on the server. Install it or choose another voice.</p>
      ) : null}
    </>
  );
}

/** Piper status, test and preview inside the Voiceover node (only when the Piper provider is selected). */
function PiperNodePanel({ config }: { config: Record<string, unknown> }) {
  const status = usePiperStatus();
  const voices = usePiperVoices();
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const [previewOpen, setPreviewOpen] = useState(false);
  const voiceId = typeof config.piperVoice === 'string' && config.piperVoice ? config.piperVoice : (voices.data?.defaultVoice ?? '');
  const selected = voices.data?.installed.find((v) => v.id === voiceId);
  const test = useMutation({
    mutationFn: () => api.post<{ ok: boolean; message: string }>('/integrations/piper/test', { mode: 'voice', voiceId }),
    onSuccess: (r) => {
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      void qc.invalidateQueries({ queryKey: ['piper'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const s = status.data;
  const ready = Boolean(s?.installed && s.voicesInstalled > 0);
  return (
    <Section title="Piper TTS (local)" aside={s ? <PiperStateBadge state={s.state} /> : undefined}>
      <div className="space-y-3 text-xs" data-testid="piper-node-panel">
        {s && !ready ? (
          <p role="alert" className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 leading-relaxed text-muted">
            {s.installed ? 'No Piper voice is installed.' : 'Piper is not installed on the server.'} Run{' '}
            <span className="font-mono text-fg">npm run setup:piper</span> in the project folder, then restart the API.{' '}
            <Link to="/integrations" className="text-accent hover:underline">
              Setup instructions
            </Link>
          </p>
        ) : null}
        <p className="leading-relaxed text-muted">
          Free and offline: no API key, no billing and no cloud request. Output is 16-bit WAV from Piper
          {selected?.sampleRate ? ` (${selected.sampleRate} Hz mono)` : ''}, converted to 48 kHz stereo PCM for rendering. Subtitles are
          timed from the measured audio per scene (estimated within a scene, not word-aligned).
        </p>
        {selected && selected.licenseClass !== 'commercial' ? (
          <p className="flex items-center gap-2 text-muted">
            <LicenseBadge cls={selected.licenseClass} /> {selected.licenseNote}
          </p>
        ) : null}
        {ready ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!canEdit} loading={test.isPending} onClick={() => test.mutate()}>
              <Zap className="h-3 w-3" /> Test voice
            </Button>
            <Button
              size="sm"
              variant={previewOpen ? 'secondary' : 'outline'}
              onClick={() => setPreviewOpen((o) => !o)}
              aria-expanded={previewOpen}
            >
              <Volume2 className="h-3 w-3" /> Preview voice
            </Button>
          </div>
        ) : null}
        {ready && previewOpen ? (
          <PiperPreviewPanel
            idPrefix="node"
            voiceId={voiceId}
            onVoiceChange={() => undefined}
            speakingRate={typeof config.speakingRate === 'number' ? config.speakingRate : 1}
            sentenceSilence={typeof config.sentenceSilence === 'number' ? config.sentenceSilence : 0.2}
            voiceVolume={typeof config.voiceVolume === 'number' ? config.voiceVolume : 1}
          />
        ) : null}
      </div>
    </Section>
  );
}

/** Wikimedia Commons notes inside the Video Generation node (only when that provider is selected). */
function WikimediaNodePanel() {
  const integrations = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<IntegrationsResponse>('/integrations') });
  const ready = integrations.data?.wikimedia?.contactConfigured;
  return (
    <Section
      title="Wikimedia Commons"
      aside={ready === undefined ? undefined : <Badge tone={ready ? 'success' : 'warning'}>{ready ? 'ready' : 'contact not set'}</Badge>}
    >
      <div className="space-y-2 text-xs leading-relaxed text-muted" data-testid="wikimedia-note">
        {ready === false ? (
          <p role="alert" className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2">
            Set <span className="font-mono">WIKIMEDIA_CONTACT</span> in .env to your email address or website and restart the API. Wikimedia
            requires contact details in the User-Agent; real-mode runs are blocked until it is set.
          </p>
        ) : null}
        <p>
          Free stock footage from commons.wikimedia.org: no API key, no account, no cost. Each scene is searched with the script&apos;s
          keywords. Real video clips are used first; when none is relevant, a licensed photo is animated with a smooth zoom or pan (if
          allowed). WebM, Ogg, MOV and MP4 files are converted with FFmpeg to 1920x1080 or 1080x1920.
        </p>
        <p>
          Only public domain, CC0 and CC BY files are accepted; share-alike, non-commercial, no-derivatives and unclear licences are
          rejected. Creators, licences, source links and the changes made are added to the YouTube description automatically.
        </p>
        <p>
          Requests are sent one at a time, cached for 24 hours and slowed down when Wikimedia asks (Retry-After). Scheduled runs are
          supported. Demo mode never contacts Wikimedia.
        </p>
        <p>
          If Commons is busy, the node waits with growing pauses and shows &quot;Waiting for provider&quot;. If it stays busy, cached
          results, licensed Commons clips from earlier runs and (if chosen) your media library fill the missing scenes (&quot;Fallback
          media&quot;). With nothing usable, the run waits and retries later, keeping the Gemini script. It never uses simulated footage.
        </p>
      </div>
    </Section>
  );
}

/** Library readiness inside the Video Generation node (only when the Local Stock Media Library provider is selected). */
function LibraryNodePanel({ config }: { config: Record<string, unknown> }) {
  const lib = useMediaLibrary();
  const s = lib.data?.summary;
  const category = typeof config.libraryCategory === 'string' ? config.libraryCategory.trim().toLowerCase() : '';
  const allowImages = config.libraryAllowImages !== false;
  const counts = s ? (category ? (s.categories[category] ?? { videos: 0, images: 0 }) : { videos: s.videos, images: s.images }) : null;
  const usable = counts ? counts.videos + (allowImages ? counts.images : 0) : null;
  const warnings = libraryWarnings(s);
  return (
    <Section
      title="Local Stock Media Library"
      aside={usable === null ? undefined : <Badge tone={usable ? 'success' : 'danger'}>{usable ? `${usable} usable` : 'not ready'}</Badge>}
    >
      <div className="space-y-2 text-xs" data-testid="library-node-panel">
        {usable === 0 ? (
          <p role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 leading-relaxed text-muted">
            No usable {allowImages ? 'videos or photos' : 'videos'}
            {category ? ` in category "${category}"` : ''}. Runs will not start until you upload media.
          </p>
        ) : null}
        <p className="leading-relaxed text-muted">
          Picks your own licensed clips by matching each scene description against their tags, category, title and description, then trims,
          crops and resizes them with FFmpeg. No Pexels or Pixabay request, so it also works in scheduled runs and in demo mode.
        </p>
        {s ? <LibrarySummaryLine summary={s} /> : null}
        {warnings.length && usable ? (
          <ul className="list-disc space-y-0.5 pl-4 text-muted">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        ) : null}
        <Link to="/settings?tab=media" className="inline-flex items-center gap-1 text-accent hover:underline">
          Manage media library <ExternalLink className="h-3 w-3" />
        </Link>
      </div>
    </Section>
  );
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
  // The accepted credential can depend on the configuration (e.g. the Video Generation provider).
  const credSpec = credentialSpecFor(def, config);
  const credentialProviders: string[] = credSpec?.providers ?? [];
  const matchingCreds = (creds.data ?? []).filter((c) => credentialProviders.includes(c.provider));
  const usesPixabay = credentialProviders.includes('pixabay');
  const color = CATEGORY_COLORS[def.category as NodeCategory];
  const status = nodeDisplayStatus(node.type, run, executionActive);
  const meta = statusMeta(node.type, status);
  const StatusGlyph = meta.icon;
  const hasOutput = Boolean(nodeExecution);
  const activeTab: PanelTab = tab === 'output' && !hasOutput ? 'parameters' : tab;

  const setConfig = (key: string, v: unknown) => update(node.id, { config: { ...config, [key]: v } }, key);

  const renderField = (f: NodeField) => (
    <Field key={f.key} label={f.label} htmlFor={`f-${node.id}-${f.key}`} help={f.help} error={fieldErrors[f.key]}>
      <div>
        <FieldInput
          field={f}
          value={config[f.key]}
          onChange={(v) => setConfig(f.key, v)}
          nodeId={node.id}
          credentialId={node.data.credentialId ?? null}
          config={config}
        />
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
              {def.credential && !credSpec ? (
                <Section title="Credential">
                  <p className="text-sm text-muted">The selected provider needs no credential.</p>
                </Section>
              ) : null}
              {credSpec ? (
                <Section title="Credential">
                  <Field
                    label={
                      <span className="flex items-center gap-1.5">
                        <KeyRound className="h-3.5 w-3.5" /> {credSpec.label}
                        {credSpec.requiredInRealMode ? (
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
                  {node.data.credentialId && !matchingCreds.some((c) => c.id === node.data.credentialId) && creds.data ? (
                    <p className="mt-2 text-xs text-warning">
                      The selected credential does not match this provider. Choose a {credSpec.label}.
                    </p>
                  ) : null}
                  {usesPixabay ? (
                    <p
                      className="mt-3 rounded-lg border border-info/30 bg-info/10 px-3 py-2 text-xs leading-relaxed text-muted"
                      data-testid="pixabay-usage-note"
                    >
                      Pixabay asks for human-initiated use: this node runs Pixabay searches only in runs you start (Execute or Retry).
                      Scheduled and webhook runs fail with a clear message until Pixabay grants permission and an admin enables it in
                      Settings → General. Results are cached for 24 hours and credited in the video’s sources.
                    </p>
                  ) : null}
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
              {node.type === 'audio.voiceover' && config.provider === 'piper' ? <PiperNodePanel config={config} /> : null}
              {node.type === 'video.generate' && config.provider === 'local_library' ? <LibraryNodePanel config={config} /> : null}
              {node.type === 'video.generate' && config.provider === 'wikimedia' ? <WikimediaNodePanel /> : null}
              {node.type === 'ai.gemini' ? <GeminiNodePanel credentialId={node.data.credentialId ?? null} demoMode={demoMode} /> : null}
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
