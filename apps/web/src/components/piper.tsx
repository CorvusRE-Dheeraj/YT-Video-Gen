import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Download, Play, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useCan } from '../hooks/auth';
import { api, errorMessage } from '../lib/api';
import { apiUrl } from '../lib/config';
import type { PiperLicenseClass, PiperPreview, PiperStatus, PiperVoicesResponse } from '../lib/types';
import { ConfirmDialog, Dialog } from './ui/dialog';
import { Badge, Button, CodeBlock, Field, Select, Textarea } from './ui/primitives';

export const DEFAULT_PREVIEW_TEXT =
  'Welcome to AI Workflow Studio. This voiceover is generated locally using Piper text-to-speech, without any paid cloud API.';

export function usePiperStatus() {
  return useQuery({ queryKey: ['piper', 'status'], queryFn: () => api.get<PiperStatus>('/integrations/piper/status'), staleTime: 10_000 });
}

export function usePiperVoices() {
  return useQuery({
    queryKey: ['piper', 'voices'],
    queryFn: () => api.get<PiperVoicesResponse>('/integrations/piper/voices'),
    staleTime: 10_000,
  });
}

const LICENSE_BADGE: Record<PiperLicenseClass, { tone: 'success' | 'info' | 'danger' | 'warning'; label: string }> = {
  commercial: { tone: 'success', label: 'Commercial use OK' },
  attribution: { tone: 'info', label: 'Attribution required' },
  non_commercial: { tone: 'danger', label: 'Non-commercial only' },
  unknown: { tone: 'warning', label: 'Licence unclear' },
};

export function LicenseBadge({ cls }: { cls: PiperLicenseClass }) {
  const b = LICENSE_BADGE[cls];
  return <Badge tone={b.tone}>{b.label}</Badge>;
}

export function PiperStateBadge({ state }: { state: PiperStatus['state'] }) {
  switch (state) {
    case 'connected':
      return (
        <Badge tone="success" dot>
          Working
        </Badge>
      );
    case 'untested':
      return (
        <Badge tone="warning" dot>
          Installed · not tested
        </Badge>
      );
    case 'error':
      return (
        <Badge tone="danger" dot>
          Last test failed
        </Badge>
      );
    case 'no_voices':
      return (
        <Badge tone="warning" dot>
          No voice installed
        </Badge>
      );
    case 'disabled':
      return <Badge dot>Disabled</Badge>;
    default:
      return <Badge dot>Not installed</Badge>;
  }
}

const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(0)} MB`;

/**
 * Generate and play a short local Piper sample. Audio is produced on the server and
 * served from a random, expiring, owner-bound URL.
 */
export function PiperPreviewPanel({
  voiceId,
  onVoiceChange,
  speakingRate = 1,
  sentenceSilence = 0.2,
  voiceVolume = 1,
  idPrefix = 'piper',
}: {
  voiceId?: string;
  onVoiceChange?: (id: string) => void;
  speakingRate?: number;
  sentenceSilence?: number;
  voiceVolume?: number;
  idPrefix?: string;
}) {
  const voices = usePiperVoices();
  const status = usePiperStatus();
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const [text, setText] = useState(DEFAULT_PREVIEW_TEXT);
  const [localVoice, setLocalVoice] = useState(voiceId ?? '');
  useEffect(() => setLocalVoice(voiceId ?? ''), [voiceId]);
  const installed = (voices.data?.installed ?? []).filter((v) => v.status === 'ok');
  const selected = localVoice || voices.data?.defaultVoice || '';
  const max = status.data?.limits.previewMaxChars ?? 600;
  const preview = useMutation({
    mutationFn: () =>
      api.post<PiperPreview>('/integrations/piper/preview', {
        voiceId: selected,
        text,
        speakingRate: Math.min(2, Math.max(0.5, speakingRate)),
        sentenceSilence,
        voiceVolume,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['piper', 'status'] }),
  });

  if (!installed.length)
    return <p className="text-xs text-muted">Install a voice first (Integrations → Piper TTS → Manage voices or npm run setup:piper).</p>;

  return (
    <div className="space-y-3" data-testid="piper-preview">
      {onVoiceChange === undefined ? (
        <Field label="Voice" htmlFor={`${idPrefix}-preview-voice`}>
          <Select id={`${idPrefix}-preview-voice`} value={selected} onChange={(e) => setLocalVoice(e.target.value)}>
            {installed.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} — {v.languageName} ({v.accent}), {v.quality}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <Field label={`Sample text (max ${max} characters)`} htmlFor={`${idPrefix}-preview-text`}>
        <Textarea
          id={`${idPrefix}-preview-text`}
          value={text}
          maxLength={max}
          onChange={(e) => setText(e.target.value)}
          className="min-h-[72px]"
        />
      </Field>
      <Button
        size="sm"
        variant="primary"
        disabled={!canEdit || !text.trim()}
        loading={preview.isPending}
        onClick={() => preview.mutate()}
        title={canEdit ? undefined : 'Editors can generate previews'}
      >
        <Play className="h-3.5 w-3.5" /> {preview.isPending ? 'Generating locally…' : 'Generate preview'}
      </Button>
      {preview.isError ? (
        <p role="alert" className="flex items-start gap-1.5 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden /> {errorMessage(preview.error)}
        </p>
      ) : null}
      {preview.data ? (
        <div className="space-y-1.5 rounded-lg border border-line bg-surface-2 p-3">
          <audio
            key={preview.data.id}
            controls
            autoPlay
            src={apiUrl(preview.data.url)}
            className="w-full"
            data-testid="piper-preview-audio"
          >
            <track kind="captions" />
          </audio>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span data-testid="piper-preview-meta">
              {preview.data.durationSeconds.toFixed(1)} s · {preview.data.voiceId} · {preview.data.sampleRate} Hz · generated locally in{' '}
              {(preview.data.elapsedMs / 1000).toFixed(1)} s
            </span>
            <a href={apiUrl(`${preview.data.url}?download=1`)} className="inline-flex items-center gap-1 text-accent hover:underline">
              <Download className="h-3 w-3" /> Download WAV
            </a>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function PiperSetupDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title="Set up Piper TTS (free, local)"
      description="One-time setup on this computer."
    >
      <ol className="list-decimal space-y-3 pl-5 text-sm leading-relaxed text-muted">
        <li>
          Install <span className="font-medium text-fg">Python 3.11–3.14</span> for Windows if it is missing (python.org or{' '}
          <span className="font-mono text-xs">winget install Python.Python.3.13</span>).
        </li>
        <li>
          In the project folder run{' '}
          <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-fg">npm run setup:piper</span>. It creates{' '}
          <span className="font-mono text-xs">.local\piper\venv</span>, installs the pinned piper-tts, downloads the default voice (verified
          by MD5) and runs a test synthesis. Running it again skips what is already installed.
        </li>
        <li>
          Restart the API (<span className="font-mono text-xs">npm run dev:api</span>), then click{' '}
          <span className="font-medium text-fg">Test voice</span> here.
        </li>
        <li>
          In a Voiceover node choose <span className="font-medium text-fg">Piper TTS — Free / Local</span> and pick a voice. No API key or
          billing account is needed.
        </li>
      </ol>
      <p className="mt-4 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-muted">
        Windows Smart App Control can block unsigned Python components. The setup pins a Piper version this PC allows and never changes
        Windows security settings. Full guide: <span className="font-mono">docs/piper-tts-setup.md</span>.
      </p>
    </Dialog>
  );
}

export function PiperVoicesDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const voices = usePiperVoices();
  const qc = useQueryClient();
  const isAdmin = useCan('ADMIN');
  const [removing, setRemoving] = useState<string | null>(null);
  const [cardFor, setCardFor] = useState<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['piper'] });
  };
  const install = useMutation({
    mutationFn: (voiceId: string) =>
      api.post<{ downloadedBytes: number; alreadyInstalled: boolean }>('/integrations/piper/voices/install', { voiceId }),
    onSuccess: (r, id) => {
      toast.success(r.alreadyInstalled ? `${id} was already installed` : `${id} installed (${mb(r.downloadedBytes)}, checksum verified)`);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (voiceId: string) => api.delete(`/integrations/piper/voices/${encodeURIComponent(voiceId)}`),
    onSuccess: () => {
      toast.success('Voice removed');
      setRemoving(null);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const installed = voices.data?.installed ?? [];
  const card = installed.find((v) => v.id === cardFor)?.modelCard ?? null;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      title="Piper voices"
      description="Voices run locally. Preview and compare them here."
    >
      <div className="space-y-6">
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-faint">Preview</h3>
          <PiperPreviewPanel idPrefix="voices-dialog" />
        </section>
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-faint">Installed ({installed.length})</h3>
          {installed.length === 0 ? <p className="text-sm text-muted">No voices installed yet.</p> : null}
          <ul className="space-y-1.5">
            {installed.map((v) => (
              <li
                key={v.id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2 text-xs"
                data-testid={`piper-installed-${v.id}`}
              >
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-fg">{v.name}</span> <span className="font-mono text-faint">{v.id}</span>
                  {v.isDefault ? (
                    <Badge tone="accent" className="ml-1.5">
                      default
                    </Badge>
                  ) : null}
                  <span className="block text-muted">
                    {v.languageName} · {v.accent} · {v.quality} · {mb(v.sizeBytes)}
                    {v.sampleRate ? ` · ${v.sampleRate} Hz` : ''} · {v.license}
                  </span>
                  {v.problem ? <span className="block text-danger">{v.problem}</span> : null}
                </span>
                <LicenseBadge cls={v.licenseClass} />
                {v.modelCard ? (
                  <Button size="sm" variant="ghost" onClick={() => setCardFor(cardFor === v.id ? null : v.id)}>
                    Model card
                  </Button>
                ) : null}
                {isAdmin && !v.isDefault ? (
                  <Button size="icon-sm" variant="ghost" aria-label={`Remove ${v.id}`} onClick={() => setRemoving(v.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          {card ? <CodeBlock value={card} className="max-h-48 whitespace-pre-wrap text-[11px]" /> : null}
        </section>
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-faint">Reviewed voices from the official catalogue</h3>
          <p className="text-xs leading-relaxed text-muted">
            Downloaded only from huggingface.co/rhasspy/piper-voices and verified against the catalogue’s size and MD5. Licences come from
            each voice’s MODEL_CARD and Piper’s licensing notes (not legal advice). For YouTube or other commercial use pick a voice marked
            “Commercial use OK”.{isAdmin ? '' : ' Only admins can install or remove voices.'}
          </p>
          <ul className="space-y-1.5">
            {(voices.data?.catalog ?? []).map((v) => (
              <li key={v.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2 text-xs">
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-fg">{v.name}</span> <span className="font-mono text-faint">{v.id}</span>
                  <span className="block text-muted">
                    {v.languageName} · {v.accent} · {v.gender} · {v.quality} · {mb(v.sizeBytes)} — {v.license}. {v.licenseNote}
                  </span>
                </span>
                <LicenseBadge cls={v.licenseClass} />
                {v.installed ? (
                  <Badge tone="success">Installed</Badge>
                ) : isAdmin ? (
                  <Button
                    size="sm"
                    loading={install.isPending && install.variables === v.id}
                    disabled={install.isPending}
                    onClick={() => install.mutate(v.id)}
                  >
                    Install ({mb(v.sizeBytes)})
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted">
            Other languages (for example Hindi or Telugu voices in the catalogue) are not reviewed here and are not claimed as supported. An
            admin can install any catalogue voice with <span className="font-mono">npm run setup:piper -- -Voices &lt;voice-id&gt;</span>{' '}
            after checking its MODEL_CARD.
          </p>
        </section>
      </div>
      <ConfirmDialog
        open={Boolean(removing)}
        onOpenChange={(v) => !v && setRemoving(null)}
        title="Remove voice?"
        description={`Deletes the local model files of ${removing ?? ''}. Workflows that use this voice will fail until it is installed again.`}
        confirmLabel="Remove"
        danger
        loading={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
      />
    </Dialog>
  );
}
