import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AudioLines,
  CheckCircle2,
  Cloud,
  Film,
  HardDrive,
  Image,
  Images,
  Library,
  Mic,
  Plug,
  Sparkles,
  Unplug,
  Video,
  XCircle,
  Youtube,
  Zap,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { useMediaLibrary } from '../components/media-library';
import { PiperSetupDialog, PiperStateBadge, PiperVoicesDialog, usePiperStatus } from '../components/piper';
import { ConfirmDialog, Dialog } from '../components/ui/dialog';
import { Badge, Button, Card, ErrorBlock, Field, Input, LoadingBlock, PageHeader } from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { api, errorMessage } from '../lib/api';
import { relativeTime } from '../lib/format';
import type { HealthResponse, IntegrationItem, IntegrationsResponse } from '../lib/types';
import { usePageTitle } from '../stores/header';

const ICONS: Record<string, typeof Plug> = {
  gemini: Sparkles,
  google_video: Video,
  google_tts: Mic,
  youtube: Youtube,
  gcs: Cloud,
  s3: HardDrive,
  pexels: Image,
  pixabay: Images,
};

function statusBadge(item: IntegrationItem) {
  switch (item.status) {
    case 'connected':
      return (
        <Badge tone="success" dot>
          Connected
        </Badge>
      );
    case 'error':
      return (
        <Badge tone="danger" dot>
          Error
        </Badge>
      );
    case 'untested':
      return (
        <Badge tone="warning" dot>
          Not tested
        </Badge>
      );
    default:
      return <Badge dot>Not connected</Badge>;
  }
}

function TestKeyDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [key, setKey] = useState('');
  const test = useMutation({
    mutationFn: () => api.post<{ ok: boolean; message: string }>('/integrations/gemini/test', { apiKey: key }),
    onSuccess: (r) => (r.ok ? toast.success(r.message) : toast.error(r.message)),
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) setKey('');
        onOpenChange(v);
      }}
      title="Test a Gemini API key"
      description="Checks the key with a free model-metadata request. The key is not stored."
      footer={
        <Button variant="primary" disabled={key.length < 10} loading={test.isPending} onClick={() => test.mutate()}>
          Test key
        </Button>
      }
    >
      <Field label="API key" htmlFor="gk">
        <Input id="gk" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
      </Field>
    </Dialog>
  );
}

function PiperCard() {
  const status = usePiperStatus();
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const [voicesOpen, setVoicesOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [checks, setChecks] = useState<{ name: string; ok: boolean; detail: string }[] | null>(null);
  const testInstall = useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean; message: string; checks: { name: string; ok: boolean; detail: string }[] }>('/integrations/piper/test', {
        mode: 'installation',
      }),
    onSuccess: (r) => {
      setChecks(r.checks);
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      void qc.invalidateQueries({ queryKey: ['piper'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const testVoice = useMutation({
    mutationFn: () => api.post<{ ok: boolean; message: string }>('/integrations/piper/test', { mode: 'voice' }),
    onSuccess: (r) => {
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      void qc.invalidateQueries({ queryKey: ['piper'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const s = status.data;
  const rows: [string, ReactNode][] = s
    ? [
        ['Type', s.type],
        ['Cost', s.cost],
        ['API key required', 'No'],
        ['Billing required', 'No'],
        ['Internet required for synthesis', 'No (after installation and model download)'],
        ['Installation', s.installed ? `Installed (${s.runtimeSource})` : s.enabled ? 'Not installed' : 'Disabled (PIPER_ENABLED=false)'],
        ['Piper version', s.version ? `${s.version}${s.version === s.pinnedVersion ? ' (pinned)' : ` (pinned: ${s.pinnedVersion})`}` : '—'],
        ['Voice models', s.voicesInstalled ? s.voiceIds.join(', ') : 'None installed'],
        ['Default voice', `${s.defaultVoice}${s.defaultVoiceInstalled ? '' : ' (not installed)'}`],
        [
          'Last successful test',
          s.lastSuccessfulTestAt ? `${relativeTime(s.lastSuccessfulTestAt)} — ${s.lastTest?.message ?? ''}` : 'Never (run “Test voice”)',
        ],
      ]
    : [];
  return (
    <Card className="mb-3 p-4" data-testid="piper-card">
      <div className="flex items-start gap-3">
        <div className="rounded-lg bg-surface-2 p-2 text-accent">
          <AudioLines className="h-5 w-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">Piper TTS</h3>
            {s ? <PiperStateBadge state={s.state} /> : null}
          </div>
          <p className="mt-0.5 text-xs text-muted">
            Free text-to-speech that runs on this computer. No API key, no billing account and no cloud request for narration.
          </p>
        </div>
      </div>
      {status.isError ? <p className="mt-3 text-xs text-danger">{errorMessage(status.error)}</p> : null}
      {s ? (
        <dl className="mt-3 grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
          {rows.map(([k, v]) => (
            <div key={k} className="flex gap-2">
              <dt className="w-44 shrink-0 text-faint">{k}</dt>
              <dd className="min-w-0 text-fg">{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {s?.lastTest && !s.lastTest.ok ? (
        <p role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
          Last test failed: {s.lastTest.message}
        </p>
      ) : null}
      {checks ? (
        <ul className="mt-3 space-y-1 text-xs" aria-label="Installation checks">
          {checks.map((c) => (
            <li key={c.name} className="flex items-center gap-2">
              {c.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-danger" aria-hidden />
              )}
              <span className="font-medium">{c.name}:</span> <span className="text-muted">{c.detail}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {canEdit ? (
          <>
            <Button size="sm" onClick={() => testInstall.mutate()} loading={testInstall.isPending}>
              Test installation
            </Button>
            <Button size="sm" variant="primary" onClick={() => testVoice.mutate()} loading={testVoice.isPending} disabled={!s?.installed}>
              <Zap className="h-3 w-3" /> Test voice
            </Button>
          </>
        ) : null}
        <Button size="sm" onClick={() => setVoicesOpen(true)} disabled={!s?.installed}>
          Manage voices
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setSetupOpen(true)}>
          Setup instructions
        </Button>
      </div>
      <PiperVoicesDialog open={voicesOpen} onOpenChange={setVoicesOpen} />
      <PiperSetupDialog open={setupOpen} onOpenChange={setSetupOpen} />
    </Card>
  );
}

function WikimediaCard({ contactConfigured }: { contactConfigured: boolean }) {
  return (
    <Card className="mb-3 p-4" data-testid="wikimedia-card">
      <div className="flex items-start gap-3">
        <div className="rounded-lg bg-surface-2 p-2 text-accent">
          <Library className="h-5 w-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">Wikimedia Commons (Free Stock Media)</h3>
            {contactConfigured ? (
              <Badge tone="success" dot>
                Ready
              </Badge>
            ) : (
              <Badge tone="warning" dot>
                Contact not set
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted">
            Free videos and photos from commons.wikimedia.org. No API key, no account and no billing. Only public domain, CC0 and CC BY
            files are used; creators, licences and changes are credited in the YouTube description automatically. Select it in a Video
            Generation node (Provider → Wikimedia Commons).
          </p>
          {contactConfigured ? null : (
            <p className="mt-2 text-xs text-warning">
              Set WIKIMEDIA_CONTACT in .env to your email address or website and restart the API. Wikimedia&apos;s User-Agent policy
              requires contact details; it is sent only to Wikimedia.
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

/** FFmpeg and the local media library: local components whose status comes from backend checks only. */
function LocalComponentCards() {
  const health = useQuery({ queryKey: ['health'], queryFn: () => api.get<HealthResponse>('/system/health'), refetchInterval: 30_000 });
  const library = useMediaLibrary();
  const ff = health.data?.checks.ffmpeg;
  const summary = library.data?.summary;
  const count = summary ? summary.videos + summary.images : null;
  return (
    <div className="mb-3 grid gap-3 md:grid-cols-2">
      <Card className="p-4" data-testid="ffmpeg-card">
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-surface-2 p-2 text-accent">
            <Film className="h-5 w-5" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">FFmpeg (rendering)</h3>
              {health.isLoading ? (
                <Badge dot>Checking…</Badge>
              ) : ff?.ok ? (
                <Badge tone="success" dot>
                  Working
                </Badge>
              ) : (
                <Badge tone="danger" dot>
                  {ff ? 'Not working' : 'Unknown'}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted">
              Local · free · no key. Renders scenes, voice, music and subtitles into an MP4 and validates it with FFprobe.
            </p>
            {ff?.detail ? (
              <p className="mt-1 truncate font-mono text-[11px] text-faint" title={ff.detail}>
                {ff.detail}
              </p>
            ) : null}
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => void health.refetch()} loading={health.isFetching}>
              <Zap className="h-3 w-3" /> Check again
            </Button>
          </div>
        </div>
      </Card>
      <Card className="p-4" data-testid="library-card">
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-surface-2 p-2 text-accent">
            <Images className="h-5 w-5" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Local Stock Media Library</h3>
              {count == null ? (
                <Badge dot>Checking…</Badge>
              ) : count > 0 ? (
                <Badge tone="success" dot>
                  {count} item{count === 1 ? '' : 's'}
                </Badge>
              ) : (
                <Badge tone="warning" dot>
                  Empty
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted">
              Local · free · no key. Your own licensed clips and photos, used as the visual source or as a fallback when Wikimedia is busy.
            </p>
            {summary ? (
              <p className="mt-1 text-xs text-faint">
                {summary.videos} videos · {summary.images} photos · {summary.landscape} landscape · {summary.portrait} portrait
              </p>
            ) : null}
            <Link to="/media-library">
              <Button size="sm" variant="ghost" className="mt-2">
                Manage library
              </Button>
            </Link>
          </div>
        </div>
      </Card>
    </div>
  );
}

export default function Integrations() {
  usePageTitle('Integrations');
  const canEdit = useCan('EDITOR');
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [testOpen, setTestOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState<{ id: string; name: string } | null>(null);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['integrations'],
    queryFn: () => api.get<IntegrationsResponse>('/integrations'),
  });

  useEffect(() => {
    const yt = params.get('youtube');
    if (!yt) return;
    if (yt === 'connected') toast.success('YouTube channel connected');
    else toast.error(`YouTube connection failed: ${params.get('message') ?? 'unknown error'}`);
    params.delete('youtube');
    params.delete('message');
    setParams(params, { replace: true });
    void qc.invalidateQueries({ queryKey: ['integrations'] });
    void qc.invalidateQueries({ queryKey: ['credentials'] });
  }, [params, setParams, qc]);

  const connect = useMutation({
    mutationFn: (credentialId?: string) =>
      api.get<{ url: string }>('/integrations/youtube/connect', credentialId ? { credentialId } : undefined),
    onSuccess: (r) => {
      window.location.assign(r.url);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const test = useMutation({
    mutationFn: (id: string) => api.post<{ ok: boolean; message: string }>(`/credentials/${id}/test`),
    onSuccess: (r) => {
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      void qc.invalidateQueries({ queryKey: ['integrations'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const disconnect = useMutation({
    mutationFn: (id: string) => api.post('/integrations/youtube/disconnect', { credentialId: id }),
    onSuccess: () => {
      toast.success('YouTube disconnected and token revoked');
      setDisconnecting(null);
      void qc.invalidateQueries({ queryKey: ['integrations'] });
      void qc.invalidateQueries({ queryKey: ['credentials'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (isLoading) return <LoadingBlock />;
  if (error || !data) return <ErrorBlock error={error} onRetry={() => void refetch()} />;

  return (
    <div className="mx-auto max-w-[1200px] p-6">
      <PageHeader title="Integrations" description="External services used by workflow nodes and their connection status." />
      {data.demoMode ? (
        <div className="mb-4 rounded-xl border border-waiting/30 bg-waiting/10 px-4 py-3 text-sm text-muted">
          <span className="font-medium text-fg">Demo mode:</span> workflows do not call these services. Connection tests below are explicit,
          free metadata requests and are allowed in demo mode.
        </div>
      ) : null}
      <PiperCard />
      <WikimediaCard contactConfigured={Boolean(data.wikimedia?.contactConfigured)} />
      <LocalComponentCards />
      <div className="grid gap-3 md:grid-cols-2">
        {data.items.map((item) => {
          const Icon = ICONS[item.id] ?? Plug;
          return (
            <Card key={item.id} className="flex flex-col p-4">
              <div className="flex items-start gap-3">
                <div className="rounded-lg bg-surface-2 p-2 text-accent">
                  <Icon className="h-5 w-5" aria-hidden />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">{item.name}</h3>
                    {statusBadge(item)}
                  </div>
                  <p className="mt-0.5 text-xs text-muted">{item.description}</p>
                </div>
              </div>
              <div className="mt-3 space-y-1.5">
                {item.credentials.map((c) => (
                  <div key={c.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-xs">
                    {c.lastTestOk ? <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden /> : <span className="h-3.5 w-3.5" />}
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">{c.name}</span>
                      {typeof c.metadata.channelTitle === 'string' ? (
                        <span className="text-muted"> · {c.metadata.channelTitle}</span>
                      ) : (
                        <span className="font-mono text-faint"> · {c.maskedHint}</span>
                      )}
                      {c.lastTestMessage ? (
                        <span className="block truncate text-faint" title={c.lastTestMessage}>
                          {c.lastTestMessage}
                        </span>
                      ) : null}
                    </span>
                    {c.lastTestedAt ? <span className="text-faint">{relativeTime(c.lastTestedAt)}</span> : null}
                    <Button size="sm" variant="ghost" onClick={() => test.mutate(c.id)} loading={test.isPending && test.variables === c.id}>
                      <Zap className="h-3 w-3" /> Test
                    </Button>
                    {item.id === 'youtube' && canEdit ? (
                      <>
                        <Button size="sm" variant="ghost" onClick={() => connect.mutate(c.id)}>
                          Reconnect
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setDisconnecting({ id: c.id, name: c.name })}
                          aria-label={`Disconnect ${c.name}`}
                        >
                          <Unplug className="h-3 w-3" />
                        </Button>
                      </>
                    ) : null}
                  </div>
                ))}
              </div>
              <div className="mt-auto flex flex-wrap items-center gap-2 pt-3">
                {item.id === 'youtube' ? (
                  item.available ? (
                    canEdit ? (
                      <Button size="sm" variant="primary" onClick={() => connect.mutate(undefined)} loading={connect.isPending}>
                        <Youtube className="h-3.5 w-3.5" /> Connect YouTube channel
                      </Button>
                    ) : null
                  ) : (
                    <p className="text-xs text-warning">{item.unavailableReason}</p>
                  )
                ) : item.id === 'gcs' || item.id === 's3' ? (
                  <p className="text-xs text-muted">
                    Active storage: <span className="font-medium text-fg">{data.storage.provider}</span>
                    {data.storage.bucket ? ` (${data.storage.bucket})` : ''} — configured with STORAGE_PROVIDER in .env.
                  </p>
                ) : canEdit ? (
                  <Link to="/credentials">
                    <Button size="sm">Add credential</Button>
                  </Link>
                ) : null}
                {item.id === 'gemini' && canEdit ? (
                  <Button size="sm" variant="ghost" onClick={() => setTestOpen(true)}>
                    Test a key without saving
                  </Button>
                ) : null}
              </div>
            </Card>
          );
        })}
      </div>
      <TestKeyDialog open={testOpen} onOpenChange={setTestOpen} />
      <ConfirmDialog
        open={Boolean(disconnecting)}
        onOpenChange={(v) => !v && setDisconnecting(null)}
        title="Disconnect YouTube?"
        description={`"${disconnecting?.name}" will be removed and its OAuth token revoked. Workflows uploading with it will fail in real mode.`}
        confirmLabel="Disconnect"
        danger
        loading={disconnect.isPending}
        onConfirm={() => disconnecting && disconnect.mutate(disconnecting.id)}
      />
    </div>
  );
}
