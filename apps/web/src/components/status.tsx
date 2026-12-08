import type { ExecutionStatus, NodeStatus, PublicationStatus, UploadStatus, VideoStatus } from '@studio/shared';
import { titleCase } from '../lib/format';
import { Badge } from './ui/primitives';

type Tone = Parameters<typeof Badge>[0]['tone'];

const execTone: Record<ExecutionStatus, Tone> = {
  QUEUED: 'neutral',
  RUNNING: 'info',
  WAITING_FOR_PROVIDER: 'waiting',
  WAITING_FOR_APPROVAL: 'warning',
  SUCCESS: 'success',
  FAILED: 'danger',
  CANCELLED: 'neutral',
  SKIPPED: 'neutral',
};

export function ExecutionStatusBadge({ status }: { status: ExecutionStatus }) {
  const label =
    status === 'WAITING_FOR_PROVIDER'
      ? 'Waiting for provider'
      : status === 'WAITING_FOR_APPROVAL'
        ? 'Awaiting approval'
        : titleCase(status);
  return (
    <Badge tone={execTone[status]} dot>
      {label}
    </Badge>
  );
}

export const nodeStatusColor: Record<NodeStatus, string> = {
  IDLE: 'var(--line-strong)',
  PENDING: 'var(--muted)',
  RUNNING: 'var(--info)',
  WAITING: 'var(--waiting)',
  SUCCESS: 'var(--success)',
  FAILED: 'var(--danger)',
  SKIPPED: 'var(--faint)',
  CANCELLED: 'var(--faint)',
};

const nodeTone: Record<NodeStatus, Tone> = {
  IDLE: 'neutral',
  PENDING: 'neutral',
  RUNNING: 'info',
  WAITING: 'waiting',
  SUCCESS: 'success',
  FAILED: 'danger',
  SKIPPED: 'neutral',
  CANCELLED: 'neutral',
};

export function NodeStatusBadge({ status }: { status: NodeStatus }) {
  return (
    <Badge tone={nodeTone[status]} dot>
      {titleCase(status)}
    </Badge>
  );
}

const videoTone: Record<VideoStatus, Tone> = {
  GENERATING: 'info',
  RENDERED: 'success',
  PENDING_APPROVAL: 'warning',
  APPROVED: 'success',
  REJECTED: 'danger',
  FAILED: 'danger',
};

export function VideoStatusBadge({ status }: { status: VideoStatus }) {
  return <Badge tone={videoTone[status]}>{titleCase(status)}</Badge>;
}

/** Upload state. Simulated uploads are always labelled as such. */
export function PublicationBadge({
  upload,
}: {
  upload: { uploadStatus: UploadStatus; publicationStatus: PublicationStatus; isSimulated: boolean } | undefined | null;
}) {
  if (!upload) return <Badge tone="neutral">Not uploaded</Badge>;
  if (upload.isSimulated) return <Badge tone="waiting">Simulated (demo)</Badge>;
  if (upload.uploadStatus !== 'UPLOADED') {
    const tone: Tone = upload.uploadStatus === 'FAILED' ? 'danger' : upload.uploadStatus === 'UNCERTAIN' ? 'warning' : 'info';
    return <Badge tone={tone}>Upload {titleCase(upload.uploadStatus)}</Badge>;
  }
  const t: Record<PublicationStatus, Tone> = {
    NOT_PUBLISHED: 'neutral',
    PRIVATE: 'neutral',
    UNLISTED: 'info',
    PUBLIC: 'success',
    SCHEDULED: 'info',
    SIMULATED: 'waiting',
  };
  return <Badge tone={t[upload.publicationStatus]}>YouTube · {titleCase(upload.publicationStatus)}</Badge>;
}

export function DemoBadge({ className }: { className?: string }) {
  return (
    <Badge tone="waiting" className={className}>
      DEMO
    </Badge>
  );
}
