import type {
  Budget,
  ExecutionStatus,
  Pricing,
  NodeStatus,
  NodeStatusDetail,
  PublicationStatus,
  Role,
  TriggerType,
  UploadStatus,
  ValidationResult,
  VideoStatus,
  WorkflowDefinition,
  WorkflowStatus,
} from '@studio/shared';

/** Response shapes of the REST API (dates arrive as ISO strings). */

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export type { Budget, Pricing };

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string | null;
  status: WorkflowStatus;
  isDemo: boolean;
  nodeCount: number;
  /** Editable with the simplified Create Video / Automation form. */
  studio?: boolean;
  /** Has an enabled Schedule Trigger (an automation). */
  hasSchedule?: boolean;
  scheduleTrigger?: { mode: string; interval: number | null; unit: string | null; cron: string | null; timezone: string | null } | null;
  /** An enabled YouTube node uploads publicly. */
  publicUpload?: boolean;
  schedule: { enabled: boolean; description: string | null; nextRunAt: string | null; lastRunAt: string | null } | null;
  lastExecution: { id: string; status: ExecutionStatus; createdAt: string } | null;
  executionCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowSchedule {
  enabled: boolean;
  description: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  timezone: string;
  pattern: string | null;
}

export interface WorkflowDetail {
  id: string;
  name: string;
  description: string | null;
  status: WorkflowStatus;
  isDemo: boolean;
  ownerId: string;
  activeVersionId: string | null;
  definition: WorkflowDefinition;
  schedule: WorkflowSchedule | null;
  activeVersion: { id: string; version: number; createdAt: string } | null;
  versionCount: number;
  upcomingRuns: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveWorkflowResponse {
  workflow: WorkflowDetail;
  validation: ValidationResult;
  activeVersionUpdated: boolean;
}

export interface Execution {
  id: string;
  workflowId: string;
  workflowVersionId: string;
  status: ExecutionStatus;
  triggerType: TriggerType;
  triggerNodeId: string;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  duration: number | null;
  errorMessage: string | null;
  failedNodeId: string | null;
  estimatedCost: number;
  retryOfId: string | null;
  cancelRequested: boolean;
  isDemo: boolean;
  createdAt: string;
  workflow?: { id: string; name: string };
}

export interface ExecutionListItem extends Execution {
  workflow: { id: string; name: string };
  /** Extra attempts over all nodes (additive list field). */
  retryCount?: number;
  failedNodeType?: string | null;
  video: { id: string; title: string } | null;
  youtubeUploads: {
    youtubeVideoId: string | null;
    youtubeUrl: string | null;
    uploadStatus: UploadStatus;
    publicationStatus: PublicationStatus;
    isSimulated: boolean;
  }[];
}

export interface NodeExecution {
  id: string;
  executionId: string;
  nodeId: string;
  nodeType: string;
  status: NodeStatus;
  input: unknown;
  output: unknown;
  attempt: number;
  progress: number | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  errorMessage: string | null;
  errorKind: string | null;
  reusedFromId: string | null;
  /** When a PENDING node waits for a delayed retry: the time of the next attempt. */
  retryAt?: string | null;
  /** "retrying", "waiting_for_provider" or "using_fallback". */
  statusDetail?: NodeStatusDetail | null;
}

export interface ExecutionLog {
  id: string;
  nodeId: string | null;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  metadata: unknown;
  timestamp: string;
}

export interface ApiUsage {
  id: string;
  nodeId: string | null;
  provider: string;
  operation: string;
  inputTokens: number | null;
  outputTokens: number | null;
  characters: number | null;
  generatedSeconds: number | null;
  requests: number;
  estimatedCost: number;
  isDemo: boolean;
  createdAt: string;
}

export interface Approval {
  id: string;
  executionId: string;
  nodeId: string;
  generatedVideoId: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REGENERATE';
  instructions: string | null;
  comment: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface YouTubeUpload {
  id: string;
  executionId: string;
  generatedVideoId: string;
  channelId: string | null;
  youtubeVideoId: string | null;
  youtubeUrl: string | null;
  bytesUploaded: number;
  totalBytes: number;
  privacyStatus: string;
  uploadStatus: UploadStatus;
  publicationStatus: PublicationStatus;
  processingStatus: string | null;
  thumbnailStatus: string | null;
  errorMessage: string | null;
  attempts: number;
  isSimulated: boolean;
  uploadedAt: string | null;
  createdAt: string;
}

export interface GeneratedVideo {
  id: string;
  executionId: string;
  workflowId: string;
  title: string;
  description: string;
  script: string;
  tags: string[];
  videoPath: string;
  thumbnailPath: string | null;
  subtitlePath: string | null;
  vttPath: string | null;
  duration: number;
  resolution: string;
  aspectRatio: string;
  fileSize: number;
  status: VideoStatus;
  isDemo: boolean;
  metadata: Record<string, unknown>;
  estimatedCost: number;
  createdAt: string;
  uploads: YouTubeUpload[];
  workflow?: { id: string; name: string };
}

export interface VideoDetail extends GeneratedVideo {
  execution: { id: string; status: ExecutionStatus; estimatedCost: number; isDemo: boolean };
  approval: Approval | null;
}

export interface ExecutionDetail extends Execution {
  workflow: { id: string; name: string };
  workflowVersion: { id: string; version: number; nodes: WorkflowDefinition['nodes']; edges: WorkflowDefinition['edges'] };
  nodes: NodeExecution[];
  video: GeneratedVideo | null;
  uploads: YouTubeUpload[];
  approvals: Approval[];
  usage: ApiUsage[];
}

export interface Credential {
  id: string;
  name: string;
  provider: string;
  maskedHint: string;
  metadata: Record<string, unknown>;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IntegrationItem {
  id: string;
  name: string;
  credentialProvider: string;
  description: string;
  credentials: Pick<Credential, 'id' | 'name' | 'maskedHint' | 'metadata' | 'lastTestOk' | 'lastTestedAt' | 'lastTestMessage'>[];
  status: 'not_connected' | 'connected' | 'untested' | 'error';
  lastSuccessfulTestAt: string | null;
  available?: boolean;
  unavailableReason?: string | null;
}

export interface IntegrationsResponse {
  demoMode: boolean;
  storage: { provider: string; bucket: string | null };
  oauthConfigured: boolean;
  /** Wikimedia Commons needs no key; only WIKIMEDIA_CONTACT (the value itself is never sent to the browser). */
  wikimedia?: { contactConfigured: boolean };
  items: IntegrationItem[];
}

export interface PiperTestStatus {
  at: string;
  ok: boolean;
  kind: 'installation' | 'voice' | 'preview';
  voiceId: string | null;
  message: string;
  durationSeconds: number | null;
  synthesized: boolean;
}

export interface PiperStatus {
  provider: string;
  type: string;
  cost: string;
  apiKeyRequired: false;
  billingRequired: false;
  internetRequiredForSynthesis: false;
  enabled: boolean;
  state: 'disabled' | 'not_installed' | 'no_voices' | 'untested' | 'connected' | 'error';
  installed: boolean;
  runtimeSource: string;
  version: string | null;
  pinnedVersion: string;
  voicesInstalled: number;
  voiceIds: string[];
  defaultVoice: string;
  defaultVoiceInstalled: boolean;
  lastTest: PiperTestStatus | null;
  lastSuccessfulTestAt: string | null;
  lastInstallationCheck: PiperTestStatus | null;
  limits: { maxCharsPerScene: number; previewMaxChars: number; timeoutMs: number; maxConcurrentJobs: number };
  busy: { running: number; queued: number };
  setupCommand: string;
  setupDoc: string;
}

export type PiperLicenseClass = 'commercial' | 'attribution' | 'non_commercial' | 'unknown';

export interface PiperVoice {
  id: string;
  name: string;
  languageCode: string;
  languageName: string;
  accent: string;
  quality: string;
  sizeBytes: number;
  sampleRate: number | null;
  numSpeakers: number;
  license: string;
  licenseClass: PiperLicenseClass;
  licenseNote: string;
  modelCard: string | null;
  status: 'ok' | 'invalid';
  problem: string | null;
  isDefault: boolean;
}

export interface PiperCatalogVoice {
  id: string;
  name: string;
  languageCode: string;
  languageName: string;
  accent: string;
  quality: string;
  gender: 'female' | 'male';
  sizeBytes: number;
  license: string;
  licenseClass: PiperLicenseClass;
  licenseNote: string;
  installed: boolean;
}

export interface PiperVoicesResponse {
  defaultVoice: string;
  installed: PiperVoice[];
  catalog: PiperCatalogVoice[];
}

export interface PiperPreview {
  id: string;
  url: string;
  durationSeconds: number;
  sampleRate: number;
  voiceId: string;
  elapsedMs: number;
  characters: number;
}

export interface Topic {
  id: string;
  topic: string;
  status: 'ACTIVE' | 'DISABLED';
  position: number;
  lastUsedAt: string | null;
  usageCount: number;
}

export interface PromptTemplate {
  id: string;
  name: string;
  description: string | null;
  content: string;
  variables: Record<string, string>;
  category: string;
  version: number;
  isExample: boolean;
  createdAt: string;
  updatedAt: string;
  _count?: { topics: number };
  topics?: Topic[];
}

export interface PromptTemplateDetail extends PromptTemplate {
  topics: Topic[];
  versions: { id: string; version: number; name: string; content: string; createdAt: string }[];
  detectedVariables: string[];
}

export interface ModeConfig {
  demoMode: boolean;
  demoFailureRate: number;
}

export interface Brand {
  brandName: string;
  website: string;
  logoAssetId: string | null;
  tone: string;
  audience: string;
  callToAction: string;
  primaryColor: string;
}

export interface ProviderPolicy {
  pixabayAutomatedUse: boolean;
  pixabayPermissionReference: string;
}

export interface SettingsResponse {
  mode: ModeConfig;
  pricing: Pricing;
  budget: Budget;
  providerPolicy: ProviderPolicy;
  brand: Brand;
  environment: { nodeEnv: string; queueDriver: string; storage: string; defaultTimezone: string };
}

export interface Notification {
  id: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  title: string;
  message: string;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface MediaAsset {
  id: string;
  kind: string;
  originalName: string | null;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  license: string | null;
  attribution: string | null;
  createdAt: string;
}

/** An item of the Local Stock Media Library (Settings → Media library). */
export interface LibraryAsset {
  id: string;
  kind: 'CLIP' | 'IMAGE';
  originalName: string | null;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  title: string | null;
  description: string | null;
  category: string | null;
  tags: string[];
  license: string | null;
  attribution: string | null;
  sourceUrl: string | null;
  createdAt: string;
}

export interface LibrarySummary {
  videos: number;
  images: number;
  landscape: number;
  portrait: number;
  square: number;
  categories: Record<string, { videos: number; images: number }>;
}

export interface LibraryResponse {
  items: LibraryAsset[];
  summary: LibrarySummary;
  total: number;
}

export interface HealthResponse {
  status: 'ok' | 'degraded';
  checks: Record<string, { ok: boolean; detail?: string; latencyMs?: number }>;
  demoMode: boolean | null;
  queueDriver: string;
  version: string;
  uptimeSeconds: number;
}

export interface DashboardResponse {
  summary: {
    totalVideos: number;
    /** All counts use one definition: completed = rendering finished. */
    videos: { completed: number; demo: number; generating: number; failed: number };
    successfulUploads: number;
    simulatedUploads: number;
    publicVideos: number;
    failedExecutions: number;
    successfulExecutions: number;
    activeWorkflows: number;
    runningExecutions: number;
    waitingApproval: number;
    pendingJobs: number;
    nextScheduled: { workflowId: string; workflowName: string; at: string | null; description: string | null } | null;
    apiUsage: { requests: number; inputTokens: number; outputTokens: number; ttsCharacters: number; generatedVideoSeconds: number };
    estimatedCost: { total: number; today: number; month: number };
    successRate: number | null;
    demo: { executions: number; videos: number };
  };
  trend: { date: string; success: number; failed: number; other: number; videos: number; demoVideos: number }[];
  recentExecutions: (Pick<
    Execution,
    'id' | 'status' | 'triggerType' | 'createdAt' | 'duration' | 'estimatedCost' | 'isDemo' | 'errorMessage'
  > & { workflow: { id: string; name: string } })[];
  recentPublished: {
    id: string;
    youtubeVideoId: string | null;
    youtubeUrl: string | null;
    publicationStatus: PublicationStatus;
    isSimulated: boolean;
    uploadedAt: string | null;
    generatedVideo: { id: string; title: string; thumbnailPath: string | null };
  }[];
  upcoming: { workflowId: string; workflowName: string; nextRunAt: string | null; description: string | null }[];
  workflowHealth: {
    id: string;
    name: string;
    successRate: number | null;
    recent: ExecutionStatus[];
    health: 'healthy' | 'degraded' | 'failing' | 'unknown';
  }[];
  integrations: { id: string; name: string; provider: string; lastTestOk: boolean | null; lastTestedAt: string | null }[];
  demoMode: boolean;
  pricingVerifiedAt: string | null;
}
