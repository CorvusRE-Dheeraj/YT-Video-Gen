import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, ExternalLink, FileText, Image as ImageIcon, Pencil, Save, Upload, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { toast } from 'sonner';
import { PublicationBadge, VideoStatusBadge } from '../components/status';
import { ConfirmDialog, Dialog } from '../components/ui/dialog';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CodeBlock,
  ErrorBlock,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Select,
  Textarea,
} from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { useCredentials, useSettings } from '../hooks/queries';
import { api, errorMessage } from '../lib/api';
import { formatBytes, formatCost, formatDateTime, formatNumber, formatSeconds } from '../lib/format';
import type { VideoDetail as Detail } from '../lib/types';
import { usePageTitle } from '../stores/header';
import { apiUrl } from '../lib/config';

function PublishDialog({
  video,
  open,
  onOpenChange,
  demoMode,
}: {
  video: Detail;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  demoMode: boolean;
}) {
  const qc = useQueryClient();
  const creds = useCredentials('youtube');
  const [credentialId, setCredentialId] = useState('');
  const [privacy, setPrivacy] = useState<'private' | 'unlisted' | 'public'>('private');
  const [typed, setTyped] = useState('');
  const needsPhrase = !demoMode && privacy === 'public';
  const publish = useMutation({
    mutationFn: () =>
      api.post<{ queued: boolean; executionId?: string }>(`/videos/${video.id}/publish`, {
        credentialId: credentialId || null,
        privacyStatus: privacy,
      }),
    onSuccess: () => {
      toast.success(demoMode ? 'Simulated upload queued (demo mode — nothing is sent to YouTube)' : 'Upload queued');
      onOpenChange(false);
      setTimeout(() => void qc.invalidateQueries({ queryKey: ['video', video.id] }), 1500);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={demoMode ? 'Simulate YouTube upload' : 'Upload to YouTube'}
      description={
        demoMode
          ? 'Demo mode: the upload state machine runs, but no request is sent to YouTube.'
          : 'This uploads the video to the selected channel using your YouTube API quota.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={publish.isPending}
            disabled={(!demoMode && !credentialId) || (needsPhrase && typed !== 'PUBLISH PUBLICLY')}
            onClick={() => publish.mutate()}
          >
            <Upload className="h-4 w-4" /> {demoMode ? 'Simulate upload' : 'Upload'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {!demoMode ? (
          <Field
            label="YouTube account"
            htmlFor="pub-cred"
            help={
              creds.data?.length ? undefined : (
                <Link to="/integrations" className="text-accent hover:underline">
                  Connect a YouTube channel first
                </Link>
              )
            }
          >
            <Select id="pub-cred" value={credentialId} onChange={(e) => setCredentialId(e.target.value)}>
              <option value="">Select…</option>
              {creds.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field
          label="Privacy"
          htmlFor="pub-privacy"
          help="Private is the default. Videos from unverified API projects are locked to private by YouTube."
        >
          <Select id="pub-privacy" value={privacy} onChange={(e) => setPrivacy(e.target.value as typeof privacy)}>
            <option value="private">Private</option>
            <option value="unlisted">Unlisted</option>
            <option value="public">Public</option>
          </Select>
        </Field>
        {needsPhrase ? (
          <Field
            label={
              <>
                Type <span className="font-mono text-fg">PUBLISH PUBLICLY</span> to confirm a public upload
              </>
            }
            htmlFor="pub-confirm"
          >
            <Input id="pub-confirm" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </Field>
        ) : null}
        <p className="text-xs text-faint">
          The video is marked as containing altered or synthetic content where configured. Each video can be uploaded only once; failed
          uploads resume instead of starting over.
        </p>
      </div>
    </Dialog>
  );
}

export default function VideoDetail() {
  const { id } = useParams();
  const qc = useQueryClient();
  const canEdit = useCan('EDITOR');
  const { data: settings } = useSettings();
  const demoMode = settings?.mode.demoMode ?? true;
  const {
    data: v,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['video', id],
    queryFn: () => api.get<Detail>(`/videos/${id}`),
    refetchInterval: (q) =>
      q.state.data?.uploads.some((u) => ['PENDING', 'SESSION_CREATED', 'UPLOADING'].includes(u.uploadStatus)) ? 3000 : false,
  });
  const [editing, setEditing] = useState(false);
  const [meta, setMeta] = useState({ title: '', description: '', tags: '' });
  const [publishOpen, setPublishOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  usePageTitle(v?.title ?? 'Video', [{ label: 'Generated Videos', to: '/videos' }]);

  const update = useMutation({
    mutationFn: () =>
      api.patch(`/videos/${id}`, {
        title: meta.title,
        description: meta.description,
        tags: meta.tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      }),
    onSuccess: () => {
      toast.success('Metadata updated');
      setEditing(false);
      void qc.invalidateQueries({ queryKey: ['video', id] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const reset = useMutation({
    mutationFn: () => api.post(`/videos/${id}/reset-upload`, { confirm: true }),
    onSuccess: () => {
      toast.success('Upload record reset');
      setResetOpen(false);
      void qc.invalidateQueries({ queryKey: ['video', id] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (isLoading) return <LoadingBlock />;
  if (error || !v) return <ErrorBlock error={error ?? new Error('Not found')} onRetry={() => void refetch()} />;
  const upload = v.uploads[0];
  const sources = (v.metadata?.sources ?? v.metadata) as unknown;
  const canPublish =
    canEdit &&
    ['RENDERED', 'APPROVED'].includes(v.status) &&
    !(upload?.uploadStatus === 'UPLOADED' && (!upload.isSimulated || demoMode)) &&
    !['PENDING', 'SESSION_CREATED', 'UPLOADING'].includes(upload?.uploadStatus ?? '');

  return (
    <div className="mx-auto max-w-[1400px] space-y-4 p-6">
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {v.title}
            {v.isDemo ? <Badge tone="waiting">DEMO</Badge> : null}
          </span>
        }
        description={
          <>
            From{' '}
            <Link to={`/workflows/${v.workflowId}`} className="text-accent hover:underline">
              {v.workflow?.name ?? 'workflow'}
            </Link>{' '}
            ·{' '}
            <Link to={`/executions/${v.executionId}`} className="text-accent hover:underline">
              execution
            </Link>{' '}
            · {formatDateTime(v.createdAt)}
          </>
        }
        actions={
          <>
            <a href={apiUrl(`/api/videos/${v.id}/download`)} download>
              <Button>
                <Download className="h-4 w-4" /> MP4
              </Button>
            </a>
            {v.subtitlePath ? (
              <a href={apiUrl(`/api/videos/${v.id}/subtitles?format=srt`)} download>
                <Button>
                  <FileText className="h-4 w-4" /> SRT
                </Button>
              </a>
            ) : null}
            {v.thumbnailPath ? (
              <a href={apiUrl(`/api/videos/${v.id}/thumbnail`)} download>
                <Button>
                  <ImageIcon className="h-4 w-4" /> Thumbnail
                </Button>
              </a>
            ) : null}
            {canPublish ? (
              <Button variant="primary" onClick={() => setPublishOpen(true)}>
                <Upload className="h-4 w-4" /> {demoMode ? 'Simulate upload' : 'Upload to YouTube'}
              </Button>
            ) : null}
          </>
        }
      />
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card className="overflow-hidden">
            <video
              src={apiUrl(`/api/videos/${v.id}/preview`)}
              controls
              preload="metadata"
              poster={v.thumbnailPath ? apiUrl(`/api/videos/${v.id}/thumbnail`) : undefined}
              className="aspect-video w-full bg-black"
              aria-label={`Video: ${v.title}`}
            >
              {v.vttPath ? (
                <track kind="captions" src={apiUrl(`/api/videos/${v.id}/subtitles?format=vtt&download=0`)} srcLang="en" label="Captions" />
              ) : null}
            </video>
          </Card>
          <Card>
            <CardHeader
              title="YouTube metadata"
              actions={
                canEdit && !(upload?.uploadStatus === 'UPLOADED' && !upload.isSimulated) ? (
                  editing ? (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                        <X className="h-3.5 w-3.5" /> Cancel
                      </Button>
                      <Button size="sm" variant="primary" onClick={() => update.mutate()} loading={update.isPending}>
                        <Save className="h-3.5 w-3.5" /> Save
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setMeta({ title: v.title, description: v.description, tags: v.tags.join(', ') });
                        setEditing(true);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" /> Edit
                    </Button>
                  )
                ) : null
              }
            />
            {editing ? (
              <div className="space-y-3 p-4">
                <Field label="Title (max 100)" htmlFor="v-title">
                  <Input id="v-title" value={meta.title} maxLength={100} onChange={(e) => setMeta({ ...meta, title: e.target.value })} />
                </Field>
                <Field label="Description" htmlFor="v-desc">
                  <Textarea
                    id="v-desc"
                    value={meta.description}
                    maxLength={5000}
                    className="min-h-[140px]"
                    onChange={(e) => setMeta({ ...meta, description: e.target.value })}
                  />
                </Field>
                <Field label="Tags (comma separated)" htmlFor="v-tags">
                  <Input id="v-tags" value={meta.tags} onChange={(e) => setMeta({ ...meta, tags: e.target.value })} />
                </Field>
              </div>
            ) : (
              <div className="space-y-3 p-4 text-sm">
                <p className="whitespace-pre-wrap text-muted">{v.description}</p>
                <div className="flex flex-wrap gap-1.5">
                  {v.tags.map((t) => (
                    <Badge key={t}>{t}</Badge>
                  ))}
                </div>
              </div>
            )}
          </Card>
          <Card>
            <CardHeader title="Script" />
            <p className="whitespace-pre-wrap p-4 text-sm leading-relaxed text-muted">{v.script}</p>
          </Card>
        </div>
        <div className="space-y-4">
          <Card>
            <CardHeader title="Status" />
            <div className="space-y-3 p-4 text-sm">
              <div className="flex flex-wrap gap-2">
                <VideoStatusBadge status={v.status} />
                <PublicationBadge upload={upload} />
              </div>
              {upload ? (
                <div className="space-y-1 text-xs text-muted">
                  {upload.isSimulated ? (
                    <p>
                      Simulated upload id <span className="font-mono">{upload.youtubeVideoId}</span>. This video is not on YouTube.
                    </p>
                  ) : upload.youtubeVideoId ? (
                    <p>
                      YouTube id <span className="font-mono">{upload.youtubeVideoId}</span>
                      {upload.processingStatus ? ` · processing: ${upload.processingStatus}` : ''}
                    </p>
                  ) : null}
                  {['UPLOADING', 'SESSION_CREATED'].includes(upload.uploadStatus) && upload.totalBytes ? (
                    <div
                      className="h-1.5 overflow-hidden rounded-full bg-surface-3"
                      role="progressbar"
                      aria-valuenow={Math.round((upload.bytesUploaded / upload.totalBytes) * 100)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div className="h-full bg-info" style={{ width: `${(upload.bytesUploaded / upload.totalBytes) * 100}%` }} />
                    </div>
                  ) : null}
                  <p>
                    Privacy: {upload.privacyStatus} · attempts: {upload.attempts}
                  </p>
                  {upload.errorMessage ? <p className="text-danger">{upload.errorMessage}</p> : null}
                  {upload.youtubeUrl && !upload.isSimulated ? (
                    <a
                      href={upload.youtubeUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1 text-accent hover:underline"
                    >
                      Open on YouTube <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : null}
                  {canEdit && ['UNCERTAIN', 'FAILED'].includes(upload.uploadStatus) ? (
                    <Button size="sm" variant="danger" className="mt-2" onClick={() => setResetOpen(true)}>
                      Reset upload record
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {v.approval ? (
                <p className="text-xs text-muted">
                  Approval: {v.approval.status.toLowerCase()}
                  {v.approval.comment ? ` — “${v.approval.comment}”` : ''}
                </p>
              ) : null}
            </div>
          </Card>
          <Card>
            <CardHeader title="Details" />
            <dl className="grid grid-cols-2 gap-px bg-line text-sm">
              {[
                ['Duration', formatSeconds(v.duration)],
                ['Resolution', v.resolution],
                ['Aspect ratio', v.aspectRatio],
                ['File size', formatBytes(v.fileSize)],
                ['Estimated cost', v.isDemo ? 'Demo (no cost)' : formatCost(v.estimatedCost)],
                ['Tags', formatNumber(v.tags.length)],
              ].map(([k, val]) => (
                <div key={k} className="bg-surface px-4 py-2.5">
                  <dt className="text-xs text-muted">{k}</dt>
                  <dd className="mt-0.5">{val}</dd>
                </div>
              ))}
            </dl>
          </Card>
          <Card>
            <CardHeader title="Sources & licensing" description="Origin of clips, voice and music used in this render." />
            <div className="p-4">
              <CodeBlock value={sources} className="max-h-80" />
            </div>
          </Card>
        </div>
      </div>
      <PublishDialog video={v} open={publishOpen} onOpenChange={setPublishOpen} demoMode={demoMode} />
      <ConfirmDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        title="Reset the upload record?"
        description="Only do this after checking YouTube Studio that this video was NOT uploaded. Resetting allows a fresh upload, which could create a duplicate if the earlier upload actually succeeded."
        confirmLabel="Reset"
        danger
        confirmText="NOT ON YOUTUBE"
        loading={reset.isPending}
        onConfirm={() => reset.mutate()}
      />
    </div>
  );
}
