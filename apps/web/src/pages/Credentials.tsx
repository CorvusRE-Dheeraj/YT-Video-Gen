import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, MoreHorizontal, Pencil, Plus, ShieldCheck, Trash2, Zap } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { ConfirmDialog, Dialog, Menu } from '../components/ui/dialog';
import { Badge, Button, Card, EmptyState, ErrorBlock, Field, Input, LoadingBlock, PageHeader, Select } from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { useCredentials } from '../hooks/queries';
import { api, errorMessage } from '../lib/api';
import { formatDateTime, relativeTime } from '../lib/format';
import type { Credential } from '../lib/types';
import { usePageTitle } from '../stores/header';

export const PROVIDER_LABELS: Record<string, string> = {
  gemini: 'Google Gemini API',
  google_tts: 'Google Cloud Text-to-Speech',
  pexels: 'Pexels',
  pixabay: 'Pixabay API',
  s3: 'S3 / GCS (HMAC)',
  http_header: 'HTTP header (for HTTP Request node)',
  youtube: 'YouTube (OAuth)',
};

const PROVIDER_FIELDS: Record<
  string,
  { key: string; label: string; secret?: boolean; placeholder?: string; optional?: boolean; help?: string }[]
> = {
  gemini: [
    { key: 'apiKey', label: 'API key', secret: true, help: 'Create one in Google AI Studio. Restrict it to the Generative Language API.' },
  ],
  google_tts: [{ key: 'apiKey', label: 'API key', secret: true, help: 'Google Cloud API key restricted to the Cloud Text-to-Speech API.' }],
  pexels: [
    { key: 'apiKey', label: 'API key', secret: true, help: 'From pexels.com/api. Pexels media is free to use under the Pexels License.' },
  ],
  pixabay: [
    {
      key: 'apiKey',
      label: 'API key',
      secret: true,
      placeholder: 'Your Pixabay API key',
      help: 'Shown on pixabay.com/api/docs once you are logged in. Media is free to use under the Pixabay Content License. Searches are cached for 24 hours; scheduled runs need Pixabay’s permission (Settings → General).',
    },
  ],
  s3: [
    { key: 'bucket', label: 'Bucket' },
    { key: 'region', label: 'Region', placeholder: 'auto' },
    {
      key: 'endpoint',
      label: 'Endpoint URL',
      optional: true,
      placeholder: 'https://storage.googleapis.com',
      help: 'Leave empty for AWS S3.',
    },
    { key: 'accessKeyId', label: 'Access key id', secret: true },
    { key: 'secretAccessKey', label: 'Secret access key', secret: true },
  ],
  http_header: [
    { key: 'headerName', label: 'Header name', placeholder: 'Authorization' },
    { key: 'headerValue', label: 'Header value', secret: true },
  ],
};

function CredentialDialog({
  open,
  onOpenChange,
  editing,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  editing: Credential | null;
}) {
  const qc = useQueryClient();
  const [provider, setProvider] = useState(editing?.provider ?? 'gemini');
  const [name, setName] = useState(editing?.name ?? '');
  const [data, setData] = useState<Record<string, string>>({});
  const [rotate, setRotate] = useState(!editing);
  const fields = PROVIDER_FIELDS[provider] ?? [];
  const mutation = useMutation({
    mutationFn: () => {
      const clean = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== ''));
      if (editing) return api.put<Credential>(`/credentials/${editing.id}`, { name, ...(rotate ? { data: clean } : {}) });
      return api.post<Credential>('/credentials', { name, provider, data: clean });
    },
    onSuccess: () => {
      toast.success(editing ? 'Credential updated' : 'Credential saved (encrypted)');
      void qc.invalidateQueries({ queryKey: ['credentials'] });
      void qc.invalidateQueries({ queryKey: ['integrations'] });
      setData({});
      onOpenChange(false);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const missing = rotate && fields.some((f) => !f.optional && !data[f.key]?.trim() && !(f.key === 'region'));
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) setData({});
        onOpenChange(v);
      }}
      title={editing ? `Edit ${editing.name}` : 'Add credential'}
      description="Secrets are encrypted with AES-256-GCM on the server and are never shown again."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim() || missing} loading={mutation.isPending} onClick={() => mutation.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !missing) mutation.mutate();
        }}
      >
        {!editing ? (
          <Field label="Type" htmlFor="c-provider">
            <Select
              id="c-provider"
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value);
                setData({});
              }}
            >
              {Object.keys(PROVIDER_FIELDS).map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABELS[p]}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label="Name" htmlFor="c-name">
          <Input id="c-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Production Gemini key" />
        </Field>
        {editing ? (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={rotate} onChange={(e) => setRotate(e.target.checked)} /> Replace the secret values
          </label>
        ) : null}
        {rotate
          ? fields.map((f) => (
              <Field key={f.key} label={`${f.label}${f.optional ? ' (optional)' : ''}`} htmlFor={`c-${f.key}`} help={f.help}>
                <Input
                  id={`c-${f.key}`}
                  type={f.secret ? 'password' : 'text'}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={data[f.key] ?? ''}
                  placeholder={f.placeholder}
                  onChange={(e) => setData({ ...data, [f.key]: e.target.value })}
                />
              </Field>
            ))
          : null}
      </form>
    </Dialog>
  );
}

export default function Credentials() {
  usePageTitle('Credentials');
  const canEdit = useCan('EDITOR');
  const qc = useQueryClient();
  const { data, isLoading, error, refetch } = useCredentials();
  const [dialog, setDialog] = useState<{ open: boolean; editing: Credential | null }>({ open: false, editing: null });
  const [deleting, setDeleting] = useState<Credential | null>(null);
  const test = useMutation({
    mutationFn: (c: Credential) => api.post<{ ok: boolean; message: string }>(`/credentials/${c.id}/test`),
    onSuccess: (r) => {
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      void qc.invalidateQueries({ queryKey: ['credentials'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (c: Credential) => api.delete(`/credentials/${c.id}`),
    onSuccess: () => {
      toast.success('Credential deleted');
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ['credentials'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <div className="mx-auto max-w-[1200px] p-6">
      <PageHeader
        title="Credentials"
        description="API keys and connections used by workflow nodes. Only you can see and use your credentials."
        actions={
          canEdit ? (
            <Button variant="primary" onClick={() => setDialog({ open: true, editing: null })}>
              <Plus className="h-4 w-4" /> Add credential
            </Button>
          ) : null
        }
      />
      <div className="mb-4 flex items-start gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
        <p>
          Secrets are encrypted at rest, never returned to the browser, excluded from logs and workflow exports. Testing a credential makes
          a free metadata request to the provider (no generation). YouTube accounts are connected through OAuth on the{' '}
          <Link to="/integrations" className="text-accent hover:underline">
            Integrations
          </Link>{' '}
          page.
        </p>
      </div>
      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : error ? (
          <ErrorBlock error={error} onRetry={() => void refetch()} />
        ) : !data?.length ? (
          <EmptyState
            icon={<KeyRound className="h-5 w-5" />}
            title="No credentials"
            description="Demo mode works without credentials. Add API keys before switching to real mode."
          />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-2 py-2 font-medium">Type</th>
                <th className="px-2 py-2 font-medium">Secret</th>
                <th className="px-2 py-2 font-medium">Last test</th>
                <th className="px-2 py-2 font-medium">Created</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id} className="border-t border-line">
                  <td className="px-4 py-3 font-medium">
                    {c.name}
                    {c.provider === 'youtube' && typeof c.metadata.channelTitle === 'string' ? (
                      <span className="block text-xs font-normal text-muted">Channel: {c.metadata.channelTitle}</span>
                    ) : null}
                  </td>
                  <td className="px-2 py-3 text-xs text-muted">{PROVIDER_LABELS[c.provider] ?? c.provider}</td>
                  <td className="px-2 py-3 font-mono text-xs text-muted">{c.maskedHint}</td>
                  <td className="px-2 py-3">
                    {c.lastTestedAt ? (
                      <span title={c.lastTestMessage ?? ''}>
                        <Badge tone={c.lastTestOk ? 'success' : 'danger'} dot>
                          {c.lastTestOk ? 'OK' : 'Failed'}
                        </Badge>
                        <span className="ml-2 text-xs text-faint">{relativeTime(c.lastTestedAt)}</span>
                      </span>
                    ) : (
                      <Badge>Not tested</Badge>
                    )}
                  </td>
                  <td className="px-2 py-3 text-xs text-muted">{formatDateTime(c.createdAt)}</td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => test.mutate(c)}
                        loading={test.isPending && test.variables?.id === c.id}
                      >
                        <Zap className="h-3.5 w-3.5" /> Test
                      </Button>
                      {canEdit ? (
                        <Menu
                          trigger={
                            <Button size="icon-sm" variant="ghost" aria-label={`Actions for ${c.name}`}>
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          }
                          items={[
                            ...(c.provider !== 'youtube'
                              ? [
                                  {
                                    label: 'Edit / rotate secret',
                                    icon: <Pencil className="h-4 w-4" />,
                                    onSelect: () => setDialog({ open: true, editing: c }),
                                  },
                                ]
                              : []),
                            { label: 'Delete', icon: <Trash2 className="h-4 w-4" />, danger: true, onSelect: () => setDeleting(c) },
                          ]}
                        />
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {dialog.open ? (
        <CredentialDialog
          key={dialog.editing?.id ?? 'new'}
          open={dialog.open}
          editing={dialog.editing}
          onOpenChange={(v) => setDialog({ open: v, editing: v ? dialog.editing : null })}
        />
      ) : null}
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => !v && setDeleting(null)}
        title="Delete credential?"
        description={`Workflows using "${deleting?.name}" will fail validation in real mode.${deleting?.provider === 'youtube' ? ' The OAuth token is also revoked at Google.' : ''}`}
        confirmLabel="Delete"
        danger
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}
