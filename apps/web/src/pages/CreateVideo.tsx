import {
  STUDIO_INTERVAL_PRESETS,
  applyStudioConfig,
  defaultStudioConfig,
  readStudioConfig,
  studioConfigSchema,
  type StudioConfig,
} from '@studio/node-registry';
import type { ValidationIssue, ValidationResult } from '@studio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CalendarClock, Info, Play, Save, Workflow } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { ProductionProgress } from '../components/studio/ProductionProgress';
import { StudioForm, type StudioErrors } from '../components/studio/StudioForm';
import { ConfirmDialog, Dialog } from '../components/ui/dialog';
import { Button, ErrorBlock, Field, LoadingBlock, PageHeader, Select } from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { useCredentials, useSettings } from '../hooks/queries';
import { ApiError, api, errorMessage } from '../lib/api';
import { localTimeZone } from '../lib/format';
import type { IntegrationsResponse, SaveWorkflowResponse, WorkflowDetail } from '../lib/types';
import { useMediaLibrary } from '../components/media-library';
import { usePageTitle } from '../stores/header';

function toErrors(config: StudioConfig): StudioErrors {
  const r = studioConfigSchema.safeParse(config);
  if (r.success) return {};
  const out: StudioErrors = {};
  for (const issue of r.error.issues) {
    const key = issue.path[0] as keyof StudioErrors | undefined;
    if (key && !out[key]) out[key] = issue.message;
  }
  return out;
}

/**
 * Create Video and Automation editing. The form edits a normal workflow through the shared
 * `applyStudioConfig` mapping, so generation, retries, scheduling and publishing all run in the
 * existing engine on the server; this page only saves, starts and observes.
 */
export default function CreateVideoPage() {
  const [params, setParams] = useSearchParams();
  const workflowId = params.get('workflow');
  const executionId = params.get('execution');
  const automationMode = params.get('mode') === 'automation';
  usePageTitle(automationMode ? (workflowId ? 'Edit automation' : 'New automation') : 'Create Video');
  // A workflow this editor just created: keep the editor mounted instead of reloading it.
  const selfSaved = useRef<string | null>(null);
  const own = !!workflowId && workflowId === selfSaved.current;

  const existing = useQuery({
    queryKey: ['workflow', workflowId],
    queryFn: () => api.get<WorkflowDetail>(`/workflows/${workflowId}`),
    enabled: !!workflowId && !own,
  });
  if (workflowId && !own && existing.isLoading) return <LoadingBlock />;
  if (workflowId && !own && existing.error) return <ErrorBlock error={existing.error} />;
  const loaded = existing.data && !own ? readStudioConfig(existing.data.definition, existing.data.name) : null;
  if (existing.data && !own && !loaded) {
    return (
      <div className="mx-auto max-w-2xl">
        <PageHeader
          title="Advanced workflow"
          description="This workflow has a custom structure that the simplified form cannot show without losing settings."
        />
        <Link to={`/workflows/${existing.data.id}`}>
          <Button variant="primary">
            <Workflow className="h-4 w-4" /> Open in Workflow Builder
          </Button>
        </Link>
      </div>
    );
  }
  return (
    <Editor
      key={!workflowId || own ? 'new' : workflowId}
      workflow={own ? null : (existing.data ?? null)}
      initial={loaded}
      executionId={executionId}
      automationMode={automationMode || !!loaded?.schedule}
      onSaved={(id) => {
        selfSaved.current = id;
        setParams(
          (p) => {
            p.set('workflow', id);
            return p;
          },
          { replace: true },
        );
      }}
      onExecution={(id) => {
        setParams(
          (p) => {
            p.set('execution', id);
            return p;
          },
          { replace: true },
        );
      }}
    />
  );
}

function Editor({
  workflow,
  initial,
  executionId,
  automationMode,
  onSaved,
  onExecution,
}: {
  workflow: WorkflowDetail | null;
  initial: StudioConfig | null;
  executionId: string | null;
  automationMode: boolean;
  onSaved: (id: string) => void;
  onExecution: (id: string) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canEdit = useCan('EDITOR');
  const settings = useSettings();
  const demoMode = settings.data?.mode.demoMode ?? true;
  const creds = useCredentials();
  const integrations = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<IntegrationsResponse>('/integrations') });
  const library = useMediaLibrary();
  const [config, setConfig] = useState<StudioConfig>(
    () =>
      initial ??
      defaultStudioConfig({
        name: automationMode ? 'New automation' : 'New video',
        timezone: localTimeZone(),
        schedule: automationMode ? { interval: 6, unit: 'hours', timezone: localTimeZone(), startDate: null } : null,
      }),
  );
  const [errors, setErrors] = useState<StudioErrors>({});
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [confirmPublic, setConfirmPublic] = useState(false);
  const [automationDialog, setAutomationDialog] = useState(false);
  const [preset, setPreset] = useState('6h');
  const [workflowRef, setWorkflowRef] = useState<WorkflowDetail | null>(workflow);
  const defaultsApplied = useRef(!!initial);

  // Smart defaults for a new video, applied once when the data arrives: first saved credential of each
  // kind, Wikimedia Commons when configured, else the local library, else the labelled demo renderer.
  useEffect(() => {
    if (defaultsApplied.current || !creds.data || !integrations.data || !library.data || !settings.data) return;
    defaultsApplied.current = true;
    const first = (provider: string) => creds.data.find((c) => c.provider === provider && c.lastTestOk !== false)?.id ?? null;
    const libraryCount = library.data.summary.videos + library.data.summary.images;
    const visual: StudioConfig['visualProvider'] = integrations.data.wikimedia?.contactConfigured
      ? 'wikimedia'
      : libraryCount > 0
        ? 'local_library'
        : settings.data.mode.demoMode
          ? 'demo'
          : 'wikimedia';
    setConfig((c) => ({ ...c, geminiCredentialId: first('gemini'), youtubeCredentialId: first('youtube'), visualProvider: visual }));
  }, [creds.data, integrations.data, library.data, settings.data]);

  const change = (next: StudioConfig) => {
    setConfig(next);
    if (Object.keys(errors).length) setErrors(toErrors(next));
  };

  /** Validate locally, then create or update the workflow. Returns the saved workflow. */
  const persist = async (cfg: StudioConfig, opts: { asNew?: boolean } = {}): Promise<WorkflowDetail> => {
    const errs = toErrors(cfg);
    setErrors(errs);
    if (Object.keys(errs).length) throw new Error('Check the highlighted fields');
    const base = opts.asNew ? undefined : workflowRef?.definition;
    const definition = applyStudioConfig(cfg, base);
    if (workflowRef && !opts.asNew) {
      const r = await api.put<SaveWorkflowResponse>(`/workflows/${workflowRef.id}`, { name: cfg.name, definition });
      setIssues(r.validation.issues);
      setWorkflowRef(r.workflow);
      return r.workflow;
    }
    const created = await api.post<WorkflowDetail>('/workflows', {
      name: cfg.name,
      description: cfg.schedule ? `Automation: ${cfg.topic}` : `Video: ${cfg.topic}`,
      definition,
    });
    void qc.invalidateQueries({ queryKey: ['workflows'] });
    return created;
  };

  const save = useMutation({
    mutationFn: () => persist(config),
    onSuccess: (wf) => {
      toast.success(automationMode ? 'Automation saved' : 'Draft saved');
      setWorkflowRef(wf);
      void qc.invalidateQueries({ queryKey: ['workflows'] });
      if (!workflowRef) onSaved(wf.id);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const generate = useMutation({
    mutationFn: async () => {
      const wf = await persist(config);
      setWorkflowRef(wf);
      if (!workflowRef) onSaved(wf.id);
      const v = await api.post<ValidationResult>(`/workflows/${wf.id}/validate`, {});
      setIssues(v.issues);
      if (!v.valid) throw new Error('Fix the problems listed above before generating');
      return api.post<{ execution: { id: string } }>(`/workflows/${wf.id}/execute`, { requestId: crypto.randomUUID() });
    },
    onSuccess: (r) => {
      onExecution(r.execution.id);
      toast.info(demoMode ? 'Generation started (demo mode — no external requests)' : 'Generation started');
      void qc.invalidateQueries({ queryKey: ['executions'] });
    },
    onError: (e) => {
      if (e instanceof ApiError && Array.isArray(e.details)) setIssues(e.details as ValidationIssue[]);
      toast.error(errorMessage(e));
    },
  });

  const saveAutomation = useMutation({
    mutationFn: async () => {
      const p = STUDIO_INTERVAL_PRESETS.find((x) => x.value === preset) ?? STUDIO_INTERVAL_PRESETS[6];
      const tz = config.timezone || localTimeZone();
      const cfg: StudioConfig = {
        ...config,
        name: config.name === 'New video' ? `${config.topic.slice(0, 60)} (automation)` : config.name,
        schedule: { interval: p.interval, unit: p.unit, timezone: tz, startDate: null },
      };
      return persist(cfg, { asNew: true });
    },
    onSuccess: () => {
      toast.success('Automation saved. It stays paused until you activate it.');
      setAutomationDialog(false);
      navigate('/automation');
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const startGenerate = () => {
    if (config.publish && config.privacy === 'public' && !demoMode) setConfirmPublic(true);
    else generate.mutate();
  };
  const busy = save.isPending || generate.isPending || saveAutomation.isPending;
  const errorIssues = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title={automationMode ? (workflowRef ? 'Edit automation' : 'New automation') : 'Create Video'}
        description={
          automationMode
            ? 'Generate and publish videos on a schedule. The server runs it, also when this browser is closed.'
            : 'Describe the video. Gemini writes the script, media and voice are added, FFmpeg renders it, and it is published if you choose.'
        }
        actions={
          workflowRef ? (
            <Link to={`/workflows/${workflowRef.id}`}>
              <Button size="sm" variant="ghost">
                <Workflow className="h-4 w-4" /> Open in Builder
              </Button>
            </Link>
          ) : undefined
        }
      />

      {demoMode ? (
        <div
          role="note"
          className="mb-4 flex items-start gap-2 rounded-xl border border-info/30 bg-info/10 px-4 py-3 text-sm"
          data-testid="demo-banner"
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
          <span>
            <span className="font-medium">Demo mode.</span> Generation runs end-to-end with labelled demo media and simulated uploads; no
            external requests are made. Switch modes in{' '}
            <Link to="/settings" className="text-accent hover:underline">
              Settings
            </Link>
            .
          </span>
        </div>
      ) : (
        <div
          role="note"
          className="mb-4 flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm"
          data-testid="real-banner"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span>
            <span className="font-medium">Real mode.</span> Generating calls the selected providers with your saved credentials
            {config.publish ? ` and uploads to YouTube as ${config.privacy}${config.requireApproval ? ' after your approval' : ''}` : ''}.
          </span>
        </div>
      )}

      {executionId ? (
        <div className="mb-4">
          <ProductionProgress executionId={executionId} demoMode={demoMode} />
        </div>
      ) : null}

      {errorIssues.length || warnings.length ? (
        <div role="alert" className="mb-4 rounded-xl border border-danger/30 bg-danger/5 px-4 py-3 text-sm" data-testid="studio-issues">
          <p className="mb-1 font-medium">{errorIssues.length ? 'Fix these before generating' : 'Warnings'}</p>
          <ul className="list-disc space-y-0.5 pl-5">
            {[...errorIssues, ...warnings].map((i, n) => (
              <li key={`${i.code}-${n}`} className={i.severity === 'error' ? 'text-danger' : 'text-warning'}>
                {i.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <fieldset disabled={!canEdit} className="min-w-0">
        <StudioForm value={config} onChange={change} errors={errors} demoMode={demoMode} mode={automationMode ? 'automation' : 'video'} />
      </fieldset>

      {canEdit ? (
        <div className="sticky bottom-0 z-10 -mx-4 mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-line bg-bg/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
          {automationMode ? (
            <>
              <Button variant="ghost" onClick={() => navigate('/automation')}>
                Back to automations
              </Button>
              <Button onClick={() => save.mutate()} loading={save.isPending} disabled={busy} data-testid="save-automation">
                <Save className="h-4 w-4" /> Save automation
              </Button>
              <Button variant="primary" onClick={startGenerate} loading={generate.isPending} disabled={busy} data-testid="generate-video">
                <Play className="h-4 w-4 fill-current" /> Run now
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => save.mutate()} loading={save.isPending} disabled={busy} data-testid="save-draft">
                <Save className="h-4 w-4" /> Save draft
              </Button>
              <Button variant="outline" onClick={() => setAutomationDialog(true)} disabled={busy} data-testid="save-as-automation">
                <CalendarClock className="h-4 w-4" /> Save as automation
              </Button>
              <Button variant="primary" onClick={startGenerate} loading={generate.isPending} disabled={busy} data-testid="generate-video">
                <Play className="h-4 w-4 fill-current" /> Generate video
              </Button>
            </>
          )}
        </div>
      ) : (
        <p className="mt-4 text-sm text-muted">You have read-only access. Ask an editor to create or run videos.</p>
      )}

      <ConfirmDialog
        open={confirmPublic}
        onOpenChange={setConfirmPublic}
        title="Publish this video publicly?"
        description="The video will be uploaded to YouTube as Public and visible to everyone."
        confirmLabel="Generate and publish"
        danger
        confirmText="PUBLISH PUBLICLY"
        loading={generate.isPending}
        onConfirm={() => {
          setConfirmPublic(false);
          generate.mutate();
        }}
      />

      <Dialog
        open={automationDialog}
        onOpenChange={setAutomationDialog}
        title="Save as automation"
        description="Creates a separate automation with these settings. It is saved paused; activate it on the Automation page."
        footer={
          <>
            <Button variant="ghost" onClick={() => setAutomationDialog(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => saveAutomation.mutate()}
              loading={saveAutomation.isPending}
              data-testid="confirm-save-automation"
            >
              Save automation
            </Button>
          </>
        }
      >
        <Field
          label="Repeat"
          htmlFor="automation-preset"
          help={`Timezone: ${config.timezone}. You can set a custom interval when editing the automation.`}
        >
          <Select id="automation-preset" value={preset} onChange={(e) => setPreset(e.target.value)}>
            {STUDIO_INTERVAL_PRESETS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </Select>
        </Field>
      </Dialog>
    </div>
  );
}
