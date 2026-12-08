import { useQuery } from '@tanstack/react-query';
import { VIDEO_STATUSES } from '@studio/shared';
import { Clapperboard } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { PublicationBadge, VideoStatusBadge } from '../components/status';
import { Badge, Card, EmptyState, ErrorBlock, Input, LoadingBlock, PageHeader, Pagination, Select } from '../components/ui/primitives';
import { api } from '../lib/api';
import { formatBytes, formatSeconds, relativeTime, titleCase } from '../lib/format';
import type { GeneratedVideo, Paginated } from '../lib/types';
import { usePageTitle } from '../stores/header';

export function VideoGrid({ published }: { published?: boolean }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['videos', published ? 'published' : 'all', page, search, status],
    queryFn: () =>
      api.get<Paginated<GeneratedVideo>>('/videos', { page, pageSize: 24, search, status, ...(published ? { published: 'true' } : {}) }),
    placeholderData: (p) => p,
  });
  return (
    <>
      <div className="mb-4 flex flex-wrap gap-2">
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
                : 'Run a workflow to generate a video.'
            }
          />
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {data.items.map((v) => (
              <Link key={v.id} to={`/videos/${v.id}`} className="group">
                <Card className="overflow-hidden transition-colors group-hover:border-line-strong">
                  <div className="relative aspect-video bg-surface-2">
                    {v.thumbnailPath ? (
                      <img src={`/api/videos/${v.id}/thumbnail`} alt="" loading="lazy" className="h-full w-full object-cover" />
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
                  </div>
                </Card>
              </Link>
            ))}
          </div>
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
  usePageTitle('Generated Videos');
  return (
    <div className="mx-auto max-w-[1500px] p-6">
      <PageHeader title="Generated Videos" description="Every rendered video with its script, subtitles, thumbnail and upload state." />
      <VideoGrid />
    </div>
  );
}
