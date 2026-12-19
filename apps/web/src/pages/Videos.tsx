import { useQuery } from '@tanstack/react-query';
import { VIDEO_STATUSES } from '@studio/shared';
import { Clapperboard, Download, ExternalLink, LayoutGrid, List, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { PublicationBadge, VideoStatusBadge } from '../components/status';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBlock,
  Input,
  LoadingBlock,
  PageHeader,
  Pagination,
  Select,
} from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { api } from '../lib/api';
import { cn, formatBytes, formatSeconds, relativeTime, titleCase } from '../lib/format';
import type { GeneratedVideo, Paginated } from '../lib/types';
import { usePageTitle } from '../stores/header';
import { videoSources } from './video-sources';
import { apiUrl } from '../lib/config';

/** A real YouTube link only: simulated uploads never get a URL. */
function realUpload(v: GeneratedVideo) {
  return v.uploads.find((u) => !u.isSimulated && u.youtubeUrl && u.youtubeVideoId) ?? null;
}

export function VideoGrid({ published }: { published?: boolean }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [view, setView] = useState<'grid' | 'list'>(() => (localStorage.getItem('studio.videos.view') === 'list' ? 'list' : 'grid'));
  const switchView = (v: 'grid' | 'list') => {
    setView(v);
    localStorage.setItem('studio.videos.view', v);
  };
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['videos', published ? 'published' : 'all', page, search, status],
    queryFn: () =>
      api.get<Paginated<GeneratedVideo>>('/videos', { page, pageSize: 24, search, status, ...(published ? { published: 'true' } : {}) }),
    placeholderData: (p) => p,
  });
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Input
          placeholder="Search by title…"
          aria-label="Search videos"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          className="max-w-xs"
        />
        {!published ? (
          <Select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            className="w-48"
            aria-label="Status"
          >
            <option value="">All statuses</option>
            {VIDEO_STATUSES.map((s) => (
              <option key={s} value={s}>
                {titleCase(s)}
              </option>
            ))}
          </Select>
        ) : null}
        <div className="ml-auto flex rounded-lg border border-line bg-surface p-0.5" role="group" aria-label="View">
          {(
            [
              ['grid', LayoutGrid, 'Grid view'],
              ['list', List, 'List view'],
            ] as const
          ).map(([v, Icon, label]) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              aria-label={label}
              title={label}
              onClick={() => switchView(v)}
              className={cn('rounded-md p-1.5 text-muted transition-colors', view === v ? 'bg-surface-2 text-fg' : 'hover:text-fg')}
              data-testid={`videos-view-${v}`}
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
        </div>
      </div>
      {isLoading ? (
        <LoadingBlock />
      ) : error ? (
        <ErrorBlock error={error} onRetry={() => void refetch()} />
      ) : !data?.items.length ? (
        <Card>
          <EmptyState
            icon={<Clapperboard className="h-5 w-5" />}
            title={published ? 'Nothing uploaded yet' : 'No videos yet'}
            description={
              published
                ? 'Videos appear here after a YouTube upload completes (simulated uploads are labelled).'
                : 'Create a video to see it here.'
            }
            action={
              !published ? (
                <Link to="/create">
                  <Button variant="primary">
                    <Plus className="h-4 w-4" /> Create video
                  </Button>
                </Link>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <>
          {view === 'grid' ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4" data-testid="videos-grid">
              {data.items.map((v) => {
                const src = videoSources(v);
                return (
                  <Link key={v.id} to={`/videos/${v.id}`} className="group">
                    <Card className="overflow-hidden transition-colors group-hover:border-line-strong">
                      <div className="relative aspect-video bg-surface-2">
                        {v.thumbnailPath ? (
                          <img src={apiUrl(`/api/videos/${v.id}/thumbnail`)} alt="" loading="lazy" className="h-full w-full object-cover" />
                        ) : (
                          <Clapperboard className="absolute inset-0 m-auto h-8 w-8 text-faint" aria-hidden />
                        )}
                        <span className="absolute bottom-2 right-2 rounded bg-black/75 px-1.5 py-0.5 text-[11px] tabular-nums text-white">
                          {formatSeconds(v.duration)}
                        </span>
                        {v.isDemo ? (
                          <Badge tone="waiting" className="absolute left-2 top-2 bg-black/70">
                            DEMO
                          </Badge>
                        ) : null}
                      </div>
                      <div className="space-y-2 p-3">
                        <h3 className="line-clamp-2 text-sm font-medium group-hover:text-accent">{v.title}</h3>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <VideoStatusBadge status={v.status} />
                          <PublicationBadge upload={v.uploads[0]} />
                        </div>
                        <p className="text-xs text-faint">
                          {v.workflow?.name} · {v.resolution} · {formatBytes(v.fileSize)} · {relativeTime(v.createdAt)}
                        </p>
                        {src.media.length ? <p className="truncate text-xs text-muted">Media: {src.media.join(', ')}</p> : null}
                      </div>
                    </Card>
                  </Link>
                );
              })}
            </div>
          ) : (
            <Card className="overflow-x-auto" data-testid="videos-list">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted">
                    <th className="px-4 py-2 font-medium">Video</th>
                    <th className="px-2 py-2 font-medium">Status</th>
                    <th className="px-2 py-2 font-medium">Duration</th>
                    <th className="px-2 py-2 font-medium">Media / voice</th>
                    <th className="px-2 py-2 font-medium">YouTube</th>
                    <th className="px-2 py-2 font-medium">Visibility</th>
                    <th className="px-2 py-2 font-medium">Created</th>
                    <th className="px-4 py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((v) => {
                    const src = videoSources(v);
                    const up = v.uploads[0];
                    const real = realUpload(v);
                    return (
                      <tr key={v.id} className="border-t border-line hover:bg-surface-2/40">
                        <td className="px-4 py-2">
                          <div className="flex items-center gap-3">
                            <div className="relative h-10 w-16 shrink-0 overflow-hidden rounded bg-surface-2">
                              {v.thumbnailPath ? (
                                <img
                                  src={apiUrl(`/api/videos/${v.id}/thumbnail`)}
                                  alt=""
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <Clapperboard className="absolute inset-0 m-auto h-4 w-4 text-faint" aria-hidden />
                              )}
                            </div>
                            <div className="min-w-0">
                              <Link to={`/videos/${v.id}`} className="block max-w-[320px] truncate font-medium hover:text-accent">
                                {v.title}
                              </Link>
                              <p className="truncate text-xs text-faint">
                                {v.workflow?.name}
                                {v.isDemo ? ' · demo' : ''}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-2 py-2">
                          <VideoStatusBadge status={v.status} />
                        </td>
                        <td className="px-2 py-2 text-xs tabular-nums text-muted">{formatSeconds(v.duration)}</td>
                        <td className="max-w-[200px] px-2 py-2 text-xs text-muted">
                          <span className="block truncate">{src.media.join(', ') || '—'}</span>
                          {src.voice ? <span className="block truncate text-faint">Voice: {titleCase(src.voice)}</span> : null}
                        </td>
                        <td className="px-2 py-2">
                          <PublicationBadge upload={up} />
                        </td>
                        <td className="px-2 py-2 text-xs text-muted">{up ? titleCase(up.privacyStatus) : '—'}</td>
                        <td className="px-2 py-2 text-xs text-muted">{relativeTime(v.createdAt)}</td>
                        <td className="px-4 py-2">
                          <div className="flex justify-end gap-1">
                            {v.videoPath && v.status !== 'FAILED' && v.status !== 'GENERATING' ? (
                              <a href={apiUrl(`/api/videos/${v.id}/download`)} aria-label={`Download ${v.title}`} title="Download MP4">
                                <Button size="icon-sm" variant="ghost">
                                  <Download className="h-4 w-4" />
                                </Button>
                              </a>
                            ) : null}
                            {real?.youtubeUrl ? (
                              <a
                                href={real.youtubeUrl}
                                target="_blank"
                                rel="noreferrer noopener"
                                aria-label="Open on YouTube"
                                title="Open on YouTube"
                              >
                                <Button size="icon-sm" variant="ghost">
                                  <ExternalLink className="h-4 w-4" />
                                </Button>
                              </a>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Card>
          )}
          {data.total > data.pageSize ? (
            <Card className="mt-3">
              <Pagination page={page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
            </Card>
          ) : null}
        </>
      )}
    </>
  );
}

export default function Videos() {
  usePageTitle('My Videos');
  const canEdit = useCan('EDITOR');
  return (
    <div className="mx-auto max-w-[1500px] p-6">
      <PageHeader
        title="My Videos"
        description="Every rendered video with its script, subtitles, thumbnail, media credits and upload state."
        actions={
          canEdit ? (
            <Link to="/create">
              <Button variant="primary">
                <Plus className="h-4 w-4" /> Create video
              </Button>
            </Link>
          ) : undefined
        }
      />
      <VideoGrid />
    </div>
  );
}
