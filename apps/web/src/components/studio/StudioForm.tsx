import {
  GEMINI_FREE_TIER_MODELS,
  GEMINI_MODEL_OPTIONS,
  STUDIO_INTERVAL_PRESETS,
  credentialSpecFor,
  requireNodeDefinition,
  schedulePreset,
  type StudioConfig,
} from '@studio/node-registry';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Clock, Film, Mic, Sparkles, Upload, Wand2, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useCredentials, usePromptTemplates } from '../../hooks/queries';
import { api } from '../../lib/api';
import { cn, localTimeZone } from '../../lib/format';
import type { IntegrationsResponse } from '../../lib/types';
import { useMediaLibrary } from '../media-library';
import { PiperPreviewPanel, usePiperStatus, usePiperVoices } from '../piper';
import { Badge, Button, Card, Field, Input, Select, Switch, Textarea } from '../ui/primitives';

export type StudioErrors = Partial<Record<keyof StudioConfig | 'schedule', string>>;

const DURATIONS = [15, 30, 45, 60];
const LANGUAGES = [
  ['en-US', 'English (US)'],
  ['en-GB', 'English (UK)'],
  ['es-ES', 'Spanish'],
  ['fr-FR', 'French'],
  ['de-DE', 'German'],
  ['hi-IN', 'Hindi'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['it-IT', 'Italian'],
] as const;
const TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Kolkata',
  'Asia/Tokyo',
  'Australia/Sydney',
];

const VISUALS: { value: StudioConfig['visualProvider']; label: string; note: string }[] = [
  {
    value: 'wikimedia',
    label: 'Wikimedia Commons — free stock media',
    note: 'Public domain, CC0 and CC BY only; credits are added to the description.',
  },
  { value: 'local_library', label: 'Local Stock Media Library — your own media', note: 'Uses the licensed clips and photos you uploaded.' },
  { value: 'stock_video', label: 'Pexels stock video (API key)', note: 'Free with a Pexels API key.' },
  {
    value: 'pixabay_video',
    label: 'Pixabay video (API key, manual runs only)',
    note: 'Pixabay asks for human-initiated use: scheduled runs are blocked.',
  },
  { value: 'google_video', label: 'Google AI video generation (paid)', note: 'Uses paid video generation on your Gemini API key.' },
  { value: 'demo', label: 'Demo renderer (simulated, labelled)', note: 'Offline test footage, clearly labelled as demo media.' },
];

export function Section({
  icon: Icon,
  title,
  description,
  children,
  aside,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <Card className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
            <Icon className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 className="text-[14.5px] font-semibold leading-snug">{title}</h2>
            {description ? <p className="mt-0.5 text-[12.5px] text-muted">{description}</p> : null}
          </div>
        </div>
        {aside}
      </div>
      <div className="space-y-4 p-4 sm:p-5">{children}</div>
    </Card>
  );
}

function Toggle({
  label,
  help,
  checked,
  onChange,
  disabled,
  testId,
}: {
  label: string;
  help?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border border-line bg-surface px-3 py-2.5" data-testid={testId}>
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        {help ? <p className="mt-0.5 text-xs text-muted">{help}</p> : null}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} label={undefined} />
      <span className="sr-only">{label}</span>
    </div>
  );
}

/** Credentials accepted by a node for the given config (the same rule the builder and validation use). */
function useNodeCredentials(nodeType: string, config: Record<string, unknown>) {
  const creds = useCredentials();
  const spec = credentialSpecFor(requireNodeDefinition(nodeType), config);
  const options = (creds.data ?? []).filter((c) => spec?.providers.includes(c.provider as never));
  return { spec, options };
}

function CredentialSelect({
  id,
  nodeType,
  config,
  value,
  onChange,
  demoMode,
}: {
  id: string;
  nodeType: string;
  config: Record<string, unknown>;
  value: string | null;
  onChange: (v: string | null) => void;
  demoMode: boolean;
}) {
  const { spec, options } = useNodeCredentials(nodeType, config);
  if (!spec) return null;
  return (
    <Field
      label={
        <span className="flex items-center gap-1.5">
          {spec.label}
          <Badge tone={demoMode ? 'neutral' : 'warning'}>{demoMode ? 'optional in demo' : 'required'}</Badge>
        </span>
      }
      htmlFor={id}
      help={
        options.length ? undefined : (
          <span>
            None saved yet.{' '}
            <Link
              to={spec.providers.includes('youtube' as never) ? '/integrations' : '/credentials'}
              className="text-accent hover:underline"
            >
              Add one
            </Link>
          </span>
        )
      }
    >
      <Select id={id} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">— Select —</option>
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {c.lastTestOk === false ? ' (last test failed)' : ''}
          </option>
        ))}
      </Select>
    </Field>
  );
}

export function StudioForm({
  value,
  onChange,
  errors,
  demoMode,
  mode,
}: {
  value: StudioConfig;
  onChange: (next: StudioConfig) => void;
  errors: StudioErrors;
  demoMode: boolean;
  mode: 'video' | 'automation';
}) {
  const c = value;
  const set = <K extends keyof StudioConfig>(k: K, v: StudioConfig[K]) => onChange({ ...c, [k]: v });
  const prompts = usePromptTemplates();
  const integrations = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<IntegrationsResponse>('/integrations') });
  const library = useMediaLibrary();
  const piper = usePiperStatus();
  const voices = usePiperVoices();
  const [advancedAi, setAdvancedAi] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const customDuration = !DURATIONS.includes(c.durationSeconds);
  const visual = VISUALS.find((v) => v.value === c.visualProvider);
  const libraryCount = library.data ? library.data.summary.videos + library.data.summary.images : null;
  const wikimediaReady = integrations.data?.wikimedia?.contactConfigured;
  const installedVoices = (voices.data?.installed ?? []).filter((v) => v.status === 'ok');
  const preset = schedulePreset(c.schedule);

  return (
    <div className="space-y-4" data-testid="studio-form">
      <Section
        icon={Film}
        title="Video details"
        description="What the video is about. Gemini writes the script, title, description and hashtags from this."
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Name" htmlFor="studio-name" error={errors.name} help="Shown in your lists; not published.">
            <Input
              id="studio-name"
              value={c.name}
              maxLength={120}
              onChange={(e) => set('name', e.target.value)}
              placeholder="e.g. Daily space facts"
            />
          </Field>
          <Field label="Video title (optional)" htmlFor="studio-title" help="Leave empty to let Gemini write the title.">
            <Input
              id="studio-title"
              value={c.title}
              maxLength={100}
              onChange={(e) => set('title', e.target.value)}
              placeholder="Generated automatically"
            />
          </Field>
        </div>
        <Field label="Topic or prompt" htmlFor="studio-topic" error={errors.topic}>
          <Textarea
            id="studio-topic"
            value={c.topic}
            maxLength={300}
            onChange={(e) => set('topic', e.target.value)}
            placeholder="e.g. Five surprising facts about the Moon"
            className="min-h-[72px]"
          />
        </Field>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Prompt template" htmlFor="studio-template" help="Optional. Reuses a saved template and rotates its topics.">
            <Select id="studio-template" value={c.promptTemplateId ?? ''} onChange={(e) => set('promptTemplateId', e.target.value || null)}>
              <option value="">— None —</option>
              {prompts.data?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Target audience" htmlFor="studio-audience">
            <Input
              id="studio-audience"
              value={c.targetAudience}
              maxLength={300}
              onChange={(e) => set('targetAudience', e.target.value)}
              placeholder="e.g. curious beginners"
            />
          </Field>
          <Field label="Content language" htmlFor="studio-language">
            <Select id="studio-language" value={c.language} onChange={(e) => set('language', e.target.value)}>
              {LANGUAGES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
              {!LANGUAGES.some(([v]) => v === c.language) ? <option value={c.language}>{c.language}</option> : null}
            </Select>
          </Field>
          <Field label="Call to action" htmlFor="studio-cta">
            <Input
              id="studio-cta"
              value={c.callToAction}
              maxLength={300}
              onChange={(e) => set('callToAction', e.target.value)}
              placeholder="e.g. Subscribe for more."
            />
          </Field>
        </div>
        <Field label="Duration" htmlFor="studio-duration" error={errors.durationSeconds}>
          <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Duration">
            {DURATIONS.map((d) => (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={c.durationSeconds === d}
                onClick={() => set('durationSeconds', d)}
                className={cn(
                  'h-9 rounded-lg border px-3.5 text-sm transition-colors',
                  c.durationSeconds === d
                    ? 'border-accent bg-accent/10 font-medium text-accent'
                    : 'border-line bg-surface hover:bg-surface-2',
                )}
              >
                {d} s
              </button>
            ))}
            <span className="flex items-center gap-1.5 text-sm text-muted">
              <span>Custom</span>
              <Input
                id="studio-duration"
                type="number"
                min={10}
                max={600}
                value={c.durationSeconds}
                onChange={(e) => set('durationSeconds', Math.max(10, Math.min(600, Number(e.target.value) || 10)))}
                className={cn('w-20', customDuration && 'border-accent')}
                aria-label="Custom duration in seconds"
              />
              <span>s</span>
            </span>
          </div>
        </Field>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Aspect ratio" htmlFor="studio-aspect">
            <Select
              id="studio-aspect"
              value={c.aspectRatio}
              onChange={(e) => set('aspectRatio', e.target.value as StudioConfig['aspectRatio'])}
            >
              <option value="16:9">Landscape 16:9 (YouTube)</option>
              <option value="9:16">Vertical 9:16 (Shorts)</option>
            </Select>
          </Field>
          <Field label="Resolution" htmlFor="studio-resolution">
            <Select
              id="studio-resolution"
              value={c.resolution}
              onChange={(e) => set('resolution', e.target.value as StudioConfig['resolution'])}
            >
              <option value="1080p">1080p ({c.aspectRatio === '16:9' ? '1920×1080' : '1080×1920'})</option>
              <option value="720p">720p ({c.aspectRatio === '16:9' ? '1280×720' : '720×1280'})</option>
            </Select>
          </Field>
        </div>
      </Section>

      <Section
        icon={Sparkles}
        title="AI script"
        description="Google Gemini writes the script, scenes, title, description and hashtags automatically."
      >
        <div className="grid gap-4 md:grid-cols-2">
          <CredentialSelect
            id="studio-gemini-cred"
            nodeType="ai.gemini"
            config={{}}
            value={c.geminiCredentialId}
            onChange={(v) => set('geminiCredentialId', v)}
            demoMode={demoMode}
          />
          <Field label="Gemini model" htmlFor="studio-gemini-model">
            <Select id="studio-gemini-model" value={c.geminiModel} onChange={(e) => set('geminiModel', e.target.value)}>
              {GEMINI_MODEL_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <button
          type="button"
          className="flex items-center gap-1.5 text-xs font-medium text-muted hover:text-fg"
          onClick={() => setAdvancedAi((v) => !v)}
          aria-expanded={advancedAi}
        >
          <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', advancedAi && 'rotate-180')} /> Advanced options: fallback models
        </button>
        {advancedAi ? (
          <div className="rounded-lg border border-line bg-surface-2/50 p-3" data-testid="studio-fallbacks">
            <p className="mb-2 text-xs text-muted">
              When the main model is busy (HTTP 503) or rate limited, these free-tier models are tried in order. The run then retries after
              about 30 s, 60 s, 120 s and 240 s, then waits for the provider.
            </p>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {GEMINI_FREE_TIER_MODELS.map((m) => (
                <label key={m} className={cn('flex items-center gap-2 text-sm', m === c.geminiModel && 'opacity-50')}>
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[var(--accent)]"
                    disabled={m === c.geminiModel}
                    checked={c.geminiFallbackModels.includes(m)}
                    onChange={(e) =>
                      set(
                        'geminiFallbackModels',
                        e.target.checked ? [...c.geminiFallbackModels, m] : c.geminiFallbackModels.filter((x) => x !== m),
                      )
                    }
                  />
                  <span className="font-mono text-xs">{m}</span>
                  {m === c.geminiModel ? <Badge tone="neutral">main</Badge> : null}
                </label>
              ))}
            </div>
          </div>
        ) : null}
      </Section>

      <Section
        icon={Wand2}
        title="Visuals"
        description="Where scene footage comes from. Licences and attribution are respected automatically."
      >
        <Field label="Visual source" htmlFor="studio-visual" help={visual?.note}>
          <Select
            id="studio-visual"
            value={c.visualProvider}
            onChange={(e) => set('visualProvider', e.target.value as StudioConfig['visualProvider'])}
          >
            {VISUALS.map((v) => (
              <option key={v.value} value={v.value}>
                {v.label}
              </option>
            ))}
          </Select>
        </Field>
        {c.visualProvider === 'wikimedia' && wikimediaReady === false && !demoMode ? (
          <p role="alert" className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-muted">
            Wikimedia Commons needs contact details: set WIKIMEDIA_CONTACT in .env and restart the API.
          </p>
        ) : null}
        {c.visualProvider === 'local_library' && libraryCount === 0 ? (
          <p role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-muted">
            Your media library is empty.{' '}
            <Link to="/media-library" className="text-accent hover:underline">
              Upload licensed media
            </Link>{' '}
            first.
          </p>
        ) : null}
        <CredentialSelect
          id="studio-visual-cred"
          nodeType="video.generate"
          config={{ provider: c.visualProvider }}
          value={c.visualCredentialId}
          onChange={(v) => set('visualCredentialId', v)}
          demoMode={demoMode}
        />
        {c.visualProvider === 'wikimedia' || c.visualProvider === 'local_library' ? (
          <Toggle
            label="Use licensed photos with a gentle zoom/pan when no video fits"
            checked={c.allowPhotos}
            onChange={(v) => set('allowPhotos', v)}
          />
        ) : null}
      </Section>

      <Section
        icon={Mic}
        title="Voiceover"
        description="Narration for the script."
        aside={c.voiceProvider === 'piper' ? <Badge tone="success">Free · local</Badge> : undefined}
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Voice engine" htmlFor="studio-voice-engine">
            <Select
              id="studio-voice-engine"
              value={c.voiceProvider}
              onChange={(e) => set('voiceProvider', e.target.value as StudioConfig['voiceProvider'])}
            >
              <option value="piper">Piper TTS — free, runs on this computer</option>
              <option value="google_tts">Google Cloud Text-to-Speech (API key)</option>
              <option value="demo">Demo voice (simulated)</option>
            </Select>
          </Field>
          {c.voiceProvider === 'piper' ? (
            <Field label="Voice" htmlFor="studio-piper-voice">
              <Select id="studio-piper-voice" value={c.piperVoice} onChange={(e) => set('piperVoice', e.target.value)}>
                <option value="">Default voice{voices.data ? ` (${voices.data.defaultVoice})` : ''}</option>
                {installedVoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} — {v.languageName} ({v.accent}){v.licenseClass === 'non_commercial' ? ' · non-commercial' : ''}
                  </option>
                ))}
              </Select>
            </Field>
          ) : (
            <CredentialSelect
              id="studio-voice-cred"
              nodeType="audio.voiceover"
              config={{ provider: c.voiceProvider }}
              value={c.voiceCredentialId}
              onChange={(v) => set('voiceCredentialId', v)}
              demoMode={demoMode}
            />
          )}
          <Field label={`Speed · ${c.speakingRate.toFixed(2)}×`} htmlFor="studio-rate">
            <input
              id="studio-rate"
              type="range"
              min={0.5}
              max={2}
              step={0.05}
              value={c.speakingRate}
              onChange={(e) => set('speakingRate', Number(e.target.value))}
              className="w-full accent-[var(--accent)]"
            />
          </Field>
          <Field label={`Volume · ${Math.round(c.voiceVolume * 100)} %`} htmlFor="studio-volume">
            <input
              id="studio-volume"
              type="range"
              min={0.1}
              max={2}
              step={0.05}
              value={c.voiceVolume}
              onChange={(e) => set('voiceVolume', Number(e.target.value))}
              className="w-full accent-[var(--accent)]"
            />
          </Field>
        </div>
        {c.voiceProvider === 'piper' && piper.data && !(piper.data.installed && piper.data.voicesInstalled > 0) ? (
          <p role="alert" className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-muted">
            Piper is not installed on the server. Run <span className="font-mono">npm run setup:piper</span>, then restart the API.
          </p>
        ) : null}
        {c.voiceProvider === 'piper' ? (
          <div>
            <Button size="sm" variant="outline" onClick={() => setPreviewOpen((v) => !v)} aria-expanded={previewOpen}>
              <Mic className="h-3.5 w-3.5" /> {previewOpen ? 'Hide preview' : 'Preview voice'}
            </Button>
            {previewOpen ? (
              <div className="mt-3">
                <PiperPreviewPanel
                  idPrefix="studio"
                  voiceId={c.piperVoice || voices.data?.defaultVoice}
                  onVoiceChange={(v) => set('piperVoice', v)}
                  speakingRate={c.speakingRate}
                  voiceVolume={c.voiceVolume}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </Section>

      <Section icon={Film} title="Finishing" description="Rendered with FFmpeg into a playable MP4.">
        <div className="grid gap-2.5 md:grid-cols-3">
          <Toggle
            label="Subtitles"
            help="Burned in and saved as SRT/VTT"
            checked={c.subtitles}
            onChange={(v) => set('subtitles', v)}
            testId="toggle-subtitles"
          />
          <Toggle
            label="Background music"
            help="Generated locally, mixed under the voice"
            checked={c.music}
            onChange={(v) => set('music', v)}
            testId="toggle-music"
          />
          <Toggle
            label="Thumbnail"
            help="Frame with the title overlaid"
            checked={c.thumbnail}
            onChange={(v) => set('thumbnail', v)}
            testId="toggle-thumbnail"
          />
        </div>
        {c.music ? (
          <Field label={`Music volume · ${Math.round(c.musicVolume * 100)} %`} htmlFor="studio-music-volume" className="max-w-sm">
            <input
              id="studio-music-volume"
              type="range"
              min={0}
              max={0.6}
              step={0.01}
              value={c.musicVolume}
              onChange={(e) => set('musicVolume', Number(e.target.value))}
              className="w-full accent-[var(--accent)]"
            />
          </Field>
        ) : null}
      </Section>

      <Section icon={Upload} title="YouTube publishing" description="New configurations upload as Private and wait for your approval.">
        <Toggle
          label="Publish to YouTube automatically"
          help="Off: the video is only rendered and saved in My Videos."
          checked={c.publish}
          onChange={(v) => set('publish', v)}
          testId="toggle-publish"
        />
        {c.publish ? (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              <CredentialSelect
                id="studio-youtube"
                nodeType="publish.youtube"
                config={{}}
                value={c.youtubeCredentialId}
                onChange={(v) => set('youtubeCredentialId', v)}
                demoMode={demoMode}
              />
              <Field
                label="Visibility"
                htmlFor="studio-privacy"
                help={c.privacy === 'public' ? 'Public uploads need a typed confirmation before they start.' : undefined}
              >
                <Select id="studio-privacy" value={c.privacy} onChange={(e) => set('privacy', e.target.value as StudioConfig['privacy'])}>
                  <option value="private">Private</option>
                  <option value="unlisted">Unlisted</option>
                  <option value="public">Public</option>
                </Select>
              </Field>
            </div>
            <Toggle
              label="Require manual approval"
              help="Review the video, title and description before it is uploaded."
              checked={c.requireApproval}
              onChange={(v) => set('requireApproval', v)}
              testId="toggle-approval"
            />
            {demoMode ? (
              <p className="text-xs text-muted">Demo mode: the upload is simulated and clearly labelled; nothing reaches YouTube.</p>
            ) : null}
          </>
        ) : null}
      </Section>

      {mode === 'automation' ? (
        <Section
          icon={Clock}
          title="Schedule"
          description="Runs on the server, also when this browser is closed. Overlapping runs are skipped."
        >
          <div className="grid gap-4 md:grid-cols-3">
            <Field label="Repeat" htmlFor="studio-repeat" error={errors.schedule}>
              <Select
                id="studio-repeat"
                value={preset === 'none' ? '6h' : preset}
                onChange={(e) => {
                  const p = STUDIO_INTERVAL_PRESETS.find((x) => x.value === e.target.value);
                  const tz = c.schedule?.timezone ?? localTimeZone();
                  set(
                    'schedule',
                    p
                      ? { interval: p.interval, unit: p.unit, timezone: tz, startDate: c.schedule?.startDate ?? null }
                      : { interval: c.schedule?.interval ?? 2, unit: c.schedule?.unit ?? 'hours', timezone: tz, startDate: null },
                  );
                }}
              >
                {STUDIO_INTERVAL_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
                <option value="custom">Custom interval…</option>
              </Select>
            </Field>
            {preset === 'custom' && c.schedule ? (
              <Field label="Every" htmlFor="studio-interval">
                <div className="flex gap-2">
                  <Input
                    id="studio-interval"
                    type="number"
                    min={1}
                    value={c.schedule.interval}
                    onChange={(e) => set('schedule', { ...c.schedule!, interval: Math.max(1, Number(e.target.value) || 1) })}
                    className="w-24"
                  />
                  <Select
                    aria-label="Interval unit"
                    value={c.schedule.unit}
                    onChange={(e) => set('schedule', { ...c.schedule!, unit: e.target.value as 'minutes' | 'hours' | 'days' | 'weeks' })}
                  >
                    <option value="minutes">minutes</option>
                    <option value="hours">hours</option>
                    <option value="days">days</option>
                    <option value="weeks">weeks</option>
                  </Select>
                </div>
              </Field>
            ) : null}
            <Field label="Timezone" htmlFor="studio-tz">
              <Select
                id="studio-tz"
                value={c.schedule?.timezone ?? 'UTC'}
                onChange={(e) => c.schedule && set('schedule', { ...c.schedule, timezone: e.target.value })}
              >
                {[...new Set([...TIMEZONES, localTimeZone(), c.schedule?.timezone ?? 'UTC'])].map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {c.schedule && c.schedule.unit === 'minutes' && c.schedule.interval < 15 ? (
            <p className="text-xs text-warning">
              A real run can take 5–10 minutes. With this interval some runs will be skipped (never overlapped).
            </p>
          ) : null}
          <Field
            label="Cost limit per run (USD, optional)"
            htmlFor="studio-cost"
            help="Uses the prices entered in Settings → Pricing. Empty = only the global budget applies."
            className="max-w-sm"
          >
            <Input
              id="studio-cost"
              type="number"
              min={0}
              step={0.01}
              value={c.maxCostPerExecution ?? ''}
              onChange={(e) => set('maxCostPerExecution', e.target.value === '' ? null : Math.max(0, Number(e.target.value)))}
            />
          </Field>
        </Section>
      ) : null}
    </div>
  );
}
