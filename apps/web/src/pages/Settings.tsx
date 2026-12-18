import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ROLES, type Role } from '@studio/shared';
import { AlertTriangle, CheckCircle2, Trash2, Upload, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { StockLibrarySection } from '../components/media-library';
import { ConfirmDialog, Dialog } from '../components/ui/dialog';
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
  Pagination,
  Select,
  Switch,
  Tabs,
  Textarea,
} from '../components/ui/primitives';
import { useCan, useMe } from '../hooks/auth';
import { useMediaAssets, useSettings } from '../hooks/queries';
import { api, errorMessage } from '../lib/api';
import { formatBytes, formatDateTime } from '../lib/format';
import type {
  Brand,
  Budget,
  HealthResponse,
  MediaAsset,
  ModeConfig,
  Paginated,
  Pricing,
  ProviderPolicy,
  SettingsResponse,
} from '../lib/types';
import { usePageTitle } from '../stores/header';

type Tab = 'general' | 'pricing' | 'budget' | 'brand' | 'media' | 'users' | 'audit' | 'system';

function useSave<T>(path: string, label: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => api.put<T>(path, body),
    onSuccess: () => {
      toast.success(`${label} saved`);
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
}

function GeneralTab({ s, isAdmin }: { s: SettingsResponse; isAdmin: boolean }) {
  const save = useSave<ModeConfig>('/settings/mode', 'Mode');
  const [confirmReal, setConfirmReal] = useState(false);
  const [rate, setRate] = useState(s.mode.demoFailureRate);
  useEffect(() => setRate(s.mode.demoFailureRate), [s.mode.demoFailureRate]);
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Execution mode" description="Controls whether workflows call real providers." />
        <div className="space-y-4 p-4">
          <div className="flex items-start justify-between gap-4 rounded-lg border border-line p-4">
            <div>
              <p className="flex items-center gap-2 text-sm font-medium">
                {s.mode.demoMode ? <Badge tone="waiting">DEMO MODE</Badge> : <Badge tone="danger">REAL MODE</Badge>}
              </p>
              <p className="mt-2 max-w-2xl text-sm text-muted">
                {s.mode.demoMode
                  ? 'No external API requests are sent. Gemini output, video clips, voiceover and YouTube uploads are simulated and clearly labelled; FFmpeg rendering runs for real so you can inspect the result. Simulated YouTube ids are never presented as real videos.'
                  : 'Workflows call Gemini, video, TTS, stock media and YouTube with your credentials and may consume paid credits. Missing or failing credentials fail the execution — there is no silent fallback to simulated success.'}
              </p>
            </div>
            <Switch
              checked={!s.mode.demoMode}
              disabled={!isAdmin || save.isPending}
              label="Real mode"
              onCheckedChange={(real) => (real ? setConfirmReal(true) : save.mutate({ ...s.mode, demoMode: true }))}
            />
          </div>
          {s.mode.demoMode ? (
            <Field
              label="Simulated provider failure rate (demo only)"
              htmlFor="fail-rate"
              help="Randomly fails simulated Gemini calls to exercise retries and error handling. 0 = never."
            >
              <div className="flex items-center gap-3">
                <input
                  id="fail-rate"
                  type="range"
                  min={0}
                  max={0.5}
                  step={0.05}
                  value={rate}
                  disabled={!isAdmin}
                  onChange={(e) => setRate(Number(e.target.value))}
                  className="w-64 accent-[var(--accent)]"
                />
                <span className="w-12 text-sm tabular-nums">{Math.round(rate * 100)}%</span>
                <Button
                  size="sm"
                  disabled={!isAdmin || rate === s.mode.demoFailureRate}
                  onClick={() => save.mutate({ ...s.mode, demoFailureRate: rate })}
                >
                  Apply
                </Button>
              </div>
            </Field>
          ) : null}
          {!isAdmin ? <p className="text-xs text-faint">Only administrators can change the mode.</p> : null}
        </div>
      </Card>
      <StockPolicyCard s={s} isAdmin={isAdmin} />
      <Card>
        <CardHeader title="Environment" description="Read-only server configuration (from .env)." />
        <dl className="grid grid-cols-2 gap-px bg-line text-sm md:grid-cols-4">
          {Object.entries(s.environment).map(([k, v]) => (
            <div key={k} className="bg-surface px-4 py-3">
              <dt className="text-xs text-muted">{k}</dt>
              <dd className="mt-0.5 font-mono text-xs">{v}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <ConfirmDialog
        open={confirmReal}
        onOpenChange={setConfirmReal}
        title="Switch to real mode?"
        description="Active workflows will call real providers on their next run, consume paid API credits and upload to YouTube with the configured privacy. Make sure budgets and credentials are set."
        confirmLabel="Switch to real mode"
        danger
        confirmText="REAL MODE"
        loading={save.isPending}
        onConfirm={() => save.mutate({ ...s.mode, demoMode: false }, { onSuccess: () => setConfirmReal(false) })}
      />
    </div>
  );
}

/**
 * Pixabay's API documentation says the API "is made for real human requests; do not
 * send lots of automated queries". Scheduled and webhook runs therefore stay off for
 * Pixabay until an admin records that Pixabay granted permission.
 */
function StockPolicyCard({ s, isAdmin }: { s: SettingsResponse; isAdmin: boolean }) {
  const save = useSave<ProviderPolicy>('/settings/provider-policy', 'Stock media policy');
  const [reference, setReference] = useState(s.providerPolicy.pixabayPermissionReference);
  const [confirmEnable, setConfirmEnable] = useState(false);
  useEffect(() => setReference(s.providerPolicy.pixabayPermissionReference), [s.providerPolicy.pixabayPermissionReference]);
  const enabled = s.providerPolicy.pixabayAutomatedUse;
  return (
    <Card>
      <CardHeader
        title="Stock media usage policy"
        description="Pixabay's API is meant for human-initiated requests. Runs you start (Execute, Retry, Regenerate) may always use Pixabay."
      />
      <div className="space-y-4 p-4">
        <div className="flex items-start justify-between gap-4 rounded-lg border border-line p-4">
          <div>
            <p className="flex items-center gap-2 text-sm font-medium">
              Pixabay in scheduled and webhook runs
              {enabled ? <Badge tone="warning">Allowed</Badge> : <Badge tone="neutral">Disabled</Badge>}
            </p>
            <p className="mt-2 max-w-2xl text-sm text-muted">
              Pixabay's API documentation asks for real human requests and no automated queries or mass downloads. Keep this off unless
              Pixabay has given you written permission for automated use. While it is off, scheduled and webhook runs that use Pixabay stop
              with a clear message instead of searching.
            </p>
            {enabled && s.providerPolicy.pixabayPermissionReference ? (
              <p className="mt-2 text-xs text-faint">Permission on record: {s.providerPolicy.pixabayPermissionReference}</p>
            ) : null}
          </div>
          <Switch
            checked={enabled}
            disabled={!isAdmin || save.isPending}
            label="Allow Pixabay in scheduled and webhook runs"
            onCheckedChange={(on) =>
              on ? setConfirmEnable(true) : save.mutate({ pixabayAutomatedUse: false, pixabayPermissionReference: reference })
            }
          />
        </div>
        {!isAdmin ? <p className="text-xs text-faint">Only administrators can change this policy.</p> : null}
      </div>
      <Dialog
        open={confirmEnable}
        onOpenChange={setConfirmEnable}
        title="Allow automated Pixabay use?"
        description="Only enable this if Pixabay has granted permission for automated (scheduled or webhook) use of its API."
        footer={
          <Button
            variant="primary"
            disabled={reference.trim().length < 3}
            loading={save.isPending}
            onClick={() =>
              save.mutate(
                { pixabayAutomatedUse: true, pixabayPermissionReference: reference.trim() },
                { onSuccess: () => setConfirmEnable(false) },
              )
            }
          >
            I have Pixabay's permission
          </Button>
        }
      >
        <Field
          label="Where is the permission documented?"
          htmlFor="pixabay-permission"
          help="For example the date and sender of Pixabay's approval email. Stored with the setting and in the audit log."
        >
          <Input id="pixabay-permission" value={reference} maxLength={300} onChange={(e) => setReference(e.target.value)} />
        </Field>
      </Dialog>
    </Card>
  );
}

const PRICE_FIELDS: { key: keyof Pricing; label: string; help: string }[] = [
  { key: 'geminiInputPer1MTokens', label: 'Gemini input, per 1M tokens', help: 'For the text model in use' },
  { key: 'geminiOutputPer1MTokens', label: 'Gemini output, per 1M tokens', help: '' },
  { key: 'videoGenerationPerSecond', label: 'Video generation, per generated second', help: '' },
  { key: 'ttsPer1MCharacters', label: 'Text-to-Speech, per 1M characters', help: 'Depends on voice tier' },
  { key: 'stockMediaPerRequest', label: 'Stock media, per request', help: 'Pexels and Pixabay are free: 0' },
  { key: 'storagePerGbMonth', label: 'Storage, per GB-month', help: 'Informational' },
];

function PricingTab({ s, isAdmin }: { s: SettingsResponse; isAdmin: boolean }) {
  const save = useSave<Pricing>('/settings/pricing', 'Pricing');
  const [p, setP] = useState<Pricing>(s.pricing);
  useEffect(() => setP(s.pricing), [s.pricing]);
  return (
    <Card>
      <CardHeader
        title="Pricing used for cost estimates"
        description="Enter current prices from the providers' official pricing pages. Values are never fetched or hard-coded by the application."
      />
      <fieldset disabled={!isAdmin} className="space-y-4 p-4">
        <div className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Provider prices change. Re-verify periodically and update the verification date; estimates are only as accurate as these numbers.
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="Currency (ISO)" htmlFor="pr-cur">
            <Input id="pr-cur" value={p.currency} maxLength={3} onChange={(e) => setP({ ...p, currency: e.target.value.toUpperCase() })} />
          </Field>
          {PRICE_FIELDS.map((f) => (
            <Field key={f.key} label={f.label} htmlFor={`pr-${f.key}`} help={f.help || undefined}>
              <Input
                id={`pr-${f.key}`}
                type="number"
                min={0}
                step="any"
                value={String(p[f.key] ?? 0)}
                onChange={(e) => setP({ ...p, [f.key]: Number(e.target.value) || 0 })}
              />
            </Field>
          ))}
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Last verified" htmlFor="pr-ver" help={p.lastVerifiedAt ? formatDateTime(p.lastVerifiedAt) : 'Never'}>
            <Button size="sm" onClick={() => setP({ ...p, lastVerifiedAt: new Date().toISOString() })}>
              <CheckCircle2 className="h-3.5 w-3.5" /> I verified these prices today
            </Button>
          </Field>
          <Field label="Source / note" htmlFor="pr-note">
            <Textarea
              id="pr-note"
              value={p.sourceNote}
              maxLength={500}
              onChange={(e) => setP({ ...p, sourceNote: e.target.value })}
              className="min-h-[60px]"
              placeholder="ai.google.dev/pricing, cloud.google.com/text-to-speech/pricing"
            />
          </Field>
        </div>
        <Button variant="primary" onClick={() => save.mutate(p)} loading={save.isPending}>
          Save pricing
        </Button>
      </fieldset>
    </Card>
  );
}

function BudgetTab({ s, isAdmin }: { s: SettingsResponse; isAdmin: boolean }) {
  const save = useSave<Budget>('/settings/budget', 'Budget');
  const [b, setB] = useState<Budget>(s.budget);
  useEffect(() => setB(s.budget), [s.budget]);
  const num = (v: string) => (v === '' ? null : Number(v));
  return (
    <Card>
      <CardHeader
        title="Budgets and limits"
        description="Checked before every billable step in real mode. Executions stop with a budget error when a limit would be exceeded."
      />
      <fieldset disabled={!isAdmin} className="grid gap-3 p-4 md:grid-cols-2">
        <Field label="Max estimated cost per execution" htmlFor="b1" help="Empty = no limit">
          <Input
            id="b1"
            type="number"
            min={0}
            step="any"
            value={b.maxCostPerExecution ?? ''}
            onChange={(e) => setB({ ...b, maxCostPerExecution: num(e.target.value) })}
          />
        </Field>
        <Field label="Daily budget" htmlFor="b2" help="Empty = no limit">
          <Input
            id="b2"
            type="number"
            min={0}
            step="any"
            value={b.dailyBudget ?? ''}
            onChange={(e) => setB({ ...b, dailyBudget: num(e.target.value) })}
          />
        </Field>
        <Field label="Monthly budget" htmlFor="b3" help="Empty = no limit">
          <Input
            id="b3"
            type="number"
            min={0}
            step="any"
            value={b.monthlyBudget ?? ''}
            onChange={(e) => setB({ ...b, monthlyBudget: num(e.target.value) })}
          />
        </Field>
        <Field label="Max videos generated per day" htmlFor="b4" help="Empty = no limit">
          <Input
            id="b4"
            type="number"
            min={0}
            value={b.maxVideosPerDay ?? ''}
            onChange={(e) => setB({ ...b, maxVideosPerDay: num(e.target.value) })}
          />
        </Field>
        <Field label="Max video duration (seconds)" htmlFor="b5">
          <Input
            id="b5"
            type="number"
            min={5}
            max={3600}
            value={b.maxVideoDurationSeconds}
            onChange={(e) => setB({ ...b, maxVideoDurationSeconds: Number(e.target.value) || 180 })}
          />
        </Field>
        <div className="md:col-span-2">
          <Button variant="primary" onClick={() => save.mutate(b)} loading={save.isPending}>
            Save limits
          </Button>
        </div>
      </fieldset>
    </Card>
  );
}

function BrandTab({ s, canEdit }: { s: SettingsResponse; canEdit: boolean }) {
  const save = useSave<Brand>('/settings/brand', 'Brand settings');
  const images = useMediaAssets('IMAGE');
  const [b, setB] = useState<Brand>(s.brand);
  useEffect(() => setB(s.brand), [s.brand]);
  return (
    <Card>
      <CardHeader
        title="Brand"
        description="Defaults for prompts ({{brand_name}}, {{target_audience}}, {{call_to_action}}) and the render logo."
      />
      <fieldset disabled={!canEdit} className="grid gap-3 p-4 md:grid-cols-2">
        <Field label="Brand name" htmlFor="br1">
          <Input id="br1" value={b.brandName} maxLength={120} onChange={(e) => setB({ ...b, brandName: e.target.value })} />
        </Field>
        <Field label="Website" htmlFor="br2">
          <Input id="br2" value={b.website} placeholder="https://" onChange={(e) => setB({ ...b, website: e.target.value })} />
        </Field>
        <Field label="Tone" htmlFor="br3">
          <Input id="br3" value={b.tone} maxLength={120} onChange={(e) => setB({ ...b, tone: e.target.value })} />
        </Field>
        <Field label="Target audience" htmlFor="br4">
          <Input id="br4" value={b.audience} maxLength={300} onChange={(e) => setB({ ...b, audience: e.target.value })} />
        </Field>
        <Field label="Call to action" htmlFor="br5">
          <Input id="br5" value={b.callToAction} maxLength={300} onChange={(e) => setB({ ...b, callToAction: e.target.value })} />
        </Field>
        <Field label="Primary color" htmlFor="br6">
          <div className="flex gap-2">
            <input
              type="color"
              aria-label="Primary color"
              value={b.primaryColor}
              onChange={(e) => setB({ ...b, primaryColor: e.target.value })}
              className="h-9 w-12 rounded border border-line bg-surface-2"
            />
            <Input id="br6" value={b.primaryColor} onChange={(e) => setB({ ...b, primaryColor: e.target.value })} className="font-mono" />
          </div>
        </Field>
        <Field label="Logo (PNG/JPEG from the media library)" htmlFor="br7">
          <Select id="br7" value={b.logoAssetId ?? ''} onChange={(e) => setB({ ...b, logoAssetId: e.target.value || null })}>
            <option value="">— None —</option>
            {images.data?.map((m) => (
              <option key={m.id} value={m.id}>
                {m.originalName ?? m.id}
              </option>
            ))}
          </Select>
        </Field>
        <div className="md:col-span-2">
          <Button variant="primary" onClick={() => save.mutate(b)} loading={save.isPending}>
            Save brand
          </Button>
        </div>
      </fieldset>
    </Card>
  );
}

function MediaTab({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const media = useMediaAssets();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [license, setLicense] = useState('');
  const [attribution, setAttribution] = useState('');
  const [deleting, setDeleting] = useState<MediaAsset | null>(null);
  const upload = useMutation({
    mutationFn: () => {
      const fd = new FormData();
      fd.append('file', file!);
      fd.append('license', license);
      if (attribution) fd.append('attribution', attribution);
      return api.upload('/media', fd);
    },
    onSuccess: () => {
      toast.success('Uploaded');
      setFile(null);
      setLicense('');
      setAttribution('');
      if (fileRef.current) fileRef.current.value = '';
      void qc.invalidateQueries({ queryKey: ['media'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (m: MediaAsset) => api.delete(`/media/${m.id}`),
    onSuccess: () => {
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ['media'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <div className="space-y-4">
      <StockLibrarySection canEdit={canEdit} />
      <h2 className="pt-4 text-sm font-semibold text-fg">Music, logos and thumbnail images</h2>
      {canEdit ? (
        <Card>
          <CardHeader
            title="Upload music or images"
            description="Only upload media you have the rights to use. MP3, WAV, M4A/AAC, OGG, PNG, JPEG, WebP. Files are verified by content, not extension."
          />
          <div className="grid gap-3 p-4 md:grid-cols-3">
            <Field label="File" htmlFor="m-file">
              <input
                id="m-file"
                ref={fileRef}
                type="file"
                accept="audio/*,image/png,image/jpeg,image/webp"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="block w-full text-sm text-muted file:mr-3 file:rounded-md file:border-0 file:bg-surface-3 file:px-3 file:py-1.5 file:text-fg"
              />
            </Field>
            <Field label="Licence / rights (required)" htmlFor="m-lic">
              <Input
                id="m-lic"
                value={license}
                maxLength={300}
                onChange={(e) => setLicense(e.target.value)}
                placeholder="Own work / CC BY 4.0 / purchased licence #…"
              />
            </Field>
            <Field label="Attribution (optional)" htmlFor="m-attr">
              <Input id="m-attr" value={attribution} maxLength={300} onChange={(e) => setAttribution(e.target.value)} />
            </Field>
            <div className="md:col-span-3">
              <Button
                variant="primary"
                disabled={!file || license.trim().length < 2}
                loading={upload.isPending}
                onClick={() => upload.mutate()}
              >
                <Upload className="h-4 w-4" /> Upload
              </Button>
            </div>
          </div>
        </Card>
      ) : null}
      <Card>
        <CardHeader title="Music and brand media" />
        {media.isLoading ? (
          <LoadingBlock />
        ) : !media.data?.length ? (
          <p className="px-4 py-6 text-sm text-muted">
            No uploaded media. Background music falls back to a locally synthesised royalty-free pad.
          </p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {media.data.map((m) => (
                <tr key={m.id} className="border-t border-line first:border-0">
                  <td className="px-4 py-2">{m.originalName ?? m.id}</td>
                  <td className="px-2 py-2">
                    <Badge>{m.kind.toLowerCase()}</Badge>
                  </td>
                  <td className="px-2 py-2 text-xs text-muted">
                    {m.license}
                    {m.attribution ? ` · ${m.attribution}` : ''}
                  </td>
                  <td className="px-2 py-2 text-xs text-muted">{formatBytes(m.sizeBytes)}</td>
                  <td className="px-4 py-2 text-right">
                    {canEdit ? (
                      <Button size="icon-sm" variant="ghost" onClick={() => setDeleting(m)} aria-label={`Delete ${m.originalName ?? m.id}`}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => !v && setDeleting(null)}
        title="Delete media file?"
        description="Nodes that reference it will fail until another file is selected."
        confirmLabel="Delete"
        danger
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  createdAt: string;
}

function UsersTab() {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data, isLoading } = useQuery({
    queryKey: ['users'],
    queryFn: () => api.get<{ items: UserRow[] }>('/users').then((r) => r.items),
  });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'EDITOR' as Role });
  const [deleting, setDeleting] = useState<UserRow | null>(null);
  const create = useMutation({
    mutationFn: () => api.post('/users', form),
    onSuccess: () => {
      toast.success('User created');
      setOpen(false);
      setForm({ name: '', email: '', password: '', role: 'EDITOR' });
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const setRole = useMutation({
    mutationFn: (v: { id: string; role: Role }) => api.patch(`/users/${v.id}`, { role: v.role }),
    onSuccess: () => {
      toast.success('Role updated; the user must sign in again');
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (u: UserRow) => api.delete(`/users/${u.id}`),
    onSuccess: () => {
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Card>
      <CardHeader
        title="Users"
        description="Admin: everything. Editor: create, edit and run own workflows. Viewer: read-only."
        actions={
          <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
            Add user
          </Button>
        }
      />
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {data?.map((u) => (
              <tr key={u.id} className="border-t border-line first:border-0">
                <td className="px-4 py-2.5">
                  {u.name}
                  <span className="block text-xs text-muted">{u.email}</span>
                </td>
                <td className="px-2 py-2.5">
                  <Select
                    value={u.role}
                    disabled={u.id === me?.id}
                    onChange={(e) => setRole.mutate({ id: u.id, role: e.target.value as Role })}
                    className="w-32"
                    aria-label={`Role for ${u.email}`}
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </Select>
                </td>
                <td className="px-2 py-2.5 text-xs text-muted">{formatDateTime(u.createdAt)}</td>
                <td className="px-4 py-2.5 text-right">
                  {u.id !== me?.id ? (
                    <Button size="icon-sm" variant="ghost" onClick={() => setDeleting(u)} aria-label={`Delete ${u.email}`}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Add user"
        footer={
          <Button
            variant="primary"
            loading={create.isPending}
            disabled={!form.name || !form.email || form.password.length < 12}
            onClick={() => create.mutate()}
          >
            Create
          </Button>
        }
      >
        <div className="space-y-3">
          <Field label="Name" htmlFor="u-n">
            <Input id="u-n" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Email" htmlFor="u-e">
            <Input id="u-e" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </Field>
          <Field label="Initial password" htmlFor="u-p" help="At least 12 characters with letters and digits. Share it securely.">
            <Input
              id="u-p"
              type="password"
              autoComplete="new-password"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
          </Field>
          <Field label="Role" htmlFor="u-r">
            <Select id="u-r" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </Dialog>
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => !v && setDeleting(null)}
        title="Delete user?"
        description={`${deleting?.email} and all of their workflows, credentials and videos will be permanently deleted.`}
        confirmLabel="Delete user"
        danger
        confirmText={deleting?.email}
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </Card>
  );
}

interface AuditRow {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: unknown;
  ip: string | null;
  createdAt: string;
  user: { email: string; name: string } | null;
}

function AuditTab() {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState('');
  const { data, isLoading, error } = useQuery({
    queryKey: ['audit', page, action],
    queryFn: () => api.get<Paginated<AuditRow>>('/audit-logs', { page, pageSize: 50, action }),
    placeholderData: (p) => p,
  });
  return (
    <Card>
      <CardHeader
        title="Audit log"
        description="Security-relevant actions. Secrets are never recorded."
        actions={
          <Input
            placeholder="Filter action prefix…"
            value={action}
            onChange={(e) => {
              setAction(e.target.value);
              setPage(1);
            }}
            className="h-8 w-56"
            aria-label="Filter audit actions"
          />
        }
      />
      {isLoading ? (
        <LoadingBlock />
      ) : error ? (
        <ErrorBlock error={error} />
      ) : (
        <table className="w-full text-xs">
          <tbody>
            {data?.items.map((a) => (
              <tr key={a.id} className="border-t border-line first:border-0 align-top">
                <td className="whitespace-nowrap px-4 py-2 text-muted">{formatDateTime(a.createdAt)}</td>
                <td className="px-2 py-2 font-mono">{a.action}</td>
                <td className="px-2 py-2 text-muted">{a.user?.email ?? 'system'}</td>
                <td className="px-2 py-2 text-muted">
                  {a.resourceType}
                  {a.resourceId ? ` · ${a.resourceId}` : ''}
                </td>
                <td className="max-w-xs truncate px-4 py-2 font-mono text-faint" title={a.metadata ? JSON.stringify(a.metadata) : ''}>
                  {a.metadata ? JSON.stringify(a.metadata) : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data && data.total > data.pageSize ? <Pagination page={page} pageSize={data.pageSize} total={data.total} onPage={setPage} /> : null}
    </Card>
  );
}

function SystemTab() {
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['health'],
    queryFn: () => api.get<HealthResponse>('/system/health'),
  });
  if (isLoading) return <LoadingBlock />;
  if (error || !data) return <ErrorBlock error={error} onRetry={() => void refetch()} />;
  return (
    <Card>
      <CardHeader
        title="System health"
        description={`Version ${data.version} · uptime ${Math.round(data.uptimeSeconds / 60)} min · queue driver ${data.queueDriver}`}
        actions={
          <Button size="sm" onClick={() => void refetch()} loading={isFetching}>
            Refresh
          </Button>
        }
      />
      <ul className="divide-y divide-line">
        {Object.entries(data.checks).map(([k, c]) => (
          <li key={k} className="flex items-center gap-3 px-4 py-3 text-sm">
            {c.ok ? (
              <CheckCircle2 className="h-4 w-4 text-success" aria-label="OK" />
            ) : (
              <XCircle className="h-4 w-4 text-danger" aria-label="Problem" />
            )}
            <span className="w-28 font-medium capitalize">{k}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted">{c.detail}</span>
            {c.latencyMs !== undefined ? <span className="text-xs tabular-nums text-faint">{c.latencyMs} ms</span> : null}
          </li>
        ))}
      </ul>
      {data.queueDriver === 'inline' ? (
        <p className="border-t border-line px-4 py-2 text-xs text-warning">
          Inline queue driver: jobs run inside the API process. Install Redis and set QUEUE_DRIVER=bullmq for separate workers, distributed
          locks and production scheduling.
        </p>
      ) : null}
    </Card>
  );
}

export default function Settings() {
  usePageTitle('Settings');
  const isAdmin = useCan('ADMIN');
  const canEdit = useCan('EDITOR');
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab | null) ?? 'general';
  const { data, isLoading, error, refetch } = useSettings();
  const tabs: { value: Tab; label: string }[] = [
    { value: 'general', label: 'General' },
    { value: 'pricing', label: 'Pricing' },
    { value: 'budget', label: 'Budgets' },
    { value: 'brand', label: 'Brand' },
    { value: 'media', label: 'Media library' },
    ...(isAdmin
      ? ([
          { value: 'users', label: 'Users' },
          { value: 'audit', label: 'Audit log' },
        ] as const)
      : []),
    { value: 'system', label: 'System' },
  ];
  return (
    <div className="mx-auto max-w-[1200px] p-6">
      <PageHeader title="Settings" />
      <Tabs className="mb-4" value={tab} onChange={(t) => setParams({ tab: t }, { replace: true })} tabs={tabs} />
      {isLoading ? (
        <LoadingBlock />
      ) : error || !data ? (
        <ErrorBlock error={error} onRetry={() => void refetch()} />
      ) : (
        <>
          {tab === 'general' ? <GeneralTab s={data} isAdmin={isAdmin} /> : null}
          {tab === 'pricing' ? <PricingTab s={data} isAdmin={isAdmin} /> : null}
          {tab === 'budget' ? <BudgetTab s={data} isAdmin={isAdmin} /> : null}
          {tab === 'brand' ? <BrandTab s={data} canEdit={canEdit} /> : null}
          {tab === 'media' ? <MediaTab canEdit={canEdit} /> : null}
          {tab === 'users' && isAdmin ? <UsersTab /> : null}
          {tab === 'audit' && isAdmin ? <AuditTab /> : null}
          {tab === 'system' ? <SystemTab /> : null}
        </>
      )}
    </div>
  );
}
