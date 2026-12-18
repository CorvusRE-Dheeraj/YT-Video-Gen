/**
 * String-literal enums shared by the API, workers and the web app.
 * These MUST stay in sync with the enums in prisma/schema.prisma.
 */

export const EXECUTION_STATUSES = [
  'QUEUED',
  'RUNNING',
  'WAITING_FOR_PROVIDER',
  'WAITING_FOR_APPROVAL',
  'SUCCESS',
  'FAILED',
  'CANCELLED',
  'SKIPPED',
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const TERMINAL_EXECUTION_STATUSES: readonly ExecutionStatus[] = ['SUCCESS', 'FAILED', 'CANCELLED', 'SKIPPED'];

export const NODE_STATUSES = ['IDLE', 'PENDING', 'RUNNING', 'WAITING', 'SUCCESS', 'FAILED', 'SKIPPED', 'CANCELLED'] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

/**
 * Finer, display-only detail next to a node status: a PENDING node may be "retrying" (after a
 * transient error) or "waiting_for_provider" (rate limited / provider busy, delayed retry); a
 * RUNNING or SUCCESS node may be "using_fallback" (substitute media instead of the chosen provider).
 */
export const NODE_STATUS_DETAILS = ['retrying', 'waiting_for_provider', 'using_fallback'] as const;
export type NodeStatusDetail = (typeof NODE_STATUS_DETAILS)[number];

export const TRIGGER_TYPES = ['MANUAL', 'SCHEDULE', 'WEBHOOK', 'RETRY'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const ROLES = ['ADMIN', 'EDITOR', 'VIEWER'] as const;
export type Role = (typeof ROLES)[number];

export const WORKFLOW_STATUSES = ['DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED'] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const VIDEO_STATUSES = ['GENERATING', 'RENDERED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'FAILED'] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export const UPLOAD_STATUSES = ['PENDING', 'SESSION_CREATED', 'UPLOADING', 'UPLOADED', 'UNCERTAIN', 'FAILED'] as const;
export type UploadStatus = (typeof UPLOAD_STATUSES)[number];

/**
 * Publication status is tracked separately from upload status:
 * a video can be uploaded successfully but remain private, still processing,
 * or be simulated in demo mode.
 */
export const PUBLICATION_STATUSES = ['NOT_PUBLISHED', 'PRIVATE', 'UNLISTED', 'PUBLIC', 'SCHEDULED', 'SIMULATED'] as const;
export type PublicationStatus = (typeof PUBLICATION_STATUSES)[number];

export const PRIVACY_STATUSES = ['private', 'unlisted', 'public'] as const;
export type PrivacyStatus = (typeof PRIVACY_STATUSES)[number];

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'REGENERATE'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const CREDENTIAL_PROVIDERS = ['gemini', 'google_tts', 'youtube', 'pexels', 'pixabay', 's3', 'http_header'] as const;
export type CredentialProvider = (typeof CREDENTIAL_PROVIDERS)[number];

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const OVERLAP_POLICIES = ['skip', 'queue'] as const;
export type OverlapPolicy = (typeof OVERLAP_POLICIES)[number];

export const ASPECT_RATIOS = ['16:9', '9:16', '1:1'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export const RESOLUTIONS: Record<AspectRatio, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};
