import type { WorkflowDefinition } from '@studio/shared';
import { z } from 'zod';
import { GEMINI_FREE_TIER_MODELS, isGeminiFreeTierModel } from './definitions.js';
import { defaultNodeConfig } from './index.js';

/**
 * The simplified "Create Video" / "Automation" form and its mapping onto the existing video workflow
 * (Trigger → Prompt → Gemini → Video Generation → Voiceover → Subtitles → Music → Render → Thumbnail →
 * Approval → YouTube → Published). Pure and shared by the web app and the API: a studio configuration is
 * just a way to edit a normal workflow, which the existing engine, scheduler and builder keep running.
 */

export const STUDIO_VISUAL_PROVIDERS = ['wikimedia', 'local_library', 'demo', 'google_video', 'stock_video', 'pixabay_video'] as const;
export type StudioVisualProvider = (typeof STUDIO_VISUAL_PROVIDERS)[number];

export const STUDIO_INTERVAL_PRESETS = [
  { value: '5m', label: 'Every 5 minutes', interval: 5, unit: 'minutes' },
  { value: '10m', label: 'Every 10 minutes', interval: 10, unit: 'minutes' },
  { value: '15m', label: 'Every 15 minutes', interval: 15, unit: 'minutes' },
  { value: '30m', label: 'Every 30 minutes', interval: 30, unit: 'minutes' },
  { value: '1h', label: 'Every hour', interval: 1, unit: 'hours' },
  { value: '3h', label: 'Every 3 hours', interval: 3, unit: 'hours' },
  { value: '6h', label: 'Every 6 hours', interval: 6, unit: 'hours' },
  { value: '1d', label: 'Daily', interval: 1, unit: 'days' },
  { value: '1w', label: 'Weekly', interval: 1, unit: 'weeks' },
] as const;

export const DEFAULT_STUDIO_PROMPT =
  'Create an engaging {{video_duration}}-second video about "{{topic}}" for {{target_audience}}. ' +
  'Open with a hook, explain 3 key ideas with concrete examples, and end with: {{call_to_action}}';

export const studioScheduleSchema = z.object({
  interval: z.number().int().min(1).max(10_000),
  unit: z.enum(['minutes', 'hours', 'days', 'weeks']),
  timezone: z.string().min(1).max(64).default('UTC'),
  startDate: z.string().max(40).nullable().default(null),
});

export const studioConfigSchema = z.object({
  name: z.string().trim().min(1, 'Give the video or automation a name').max(120),
  topic: z.string().trim().min(1, 'Enter a topic or prompt').max(300),
  prompt: z.string().max(10_000).default(''),
  title: z.string().max(100).default(''),
  promptTemplateId: z.string().max(64).nullable().default(null),
  targetAudience: z.string().max(300).default(''),
  callToAction: z.string().max(300).default(''),
  language: z.string().min(2).max(35).default('en-US'),
  durationSeconds: z.number().int().min(10).max(600).default(30),
  aspectRatio: z.enum(['16:9', '9:16']).default('16:9'),
  resolution: z.enum(['720p', '1080p']).default('1080p'),

  geminiCredentialId: z.string().max(64).nullable().default(null),
  geminiModel: z.string().min(1).max(80).default('gemini-3.5-flash-lite'),
  geminiFallbackModels: z
    .array(z.string().max(80))
    .max(4)
    .default(['gemini-3.6-flash', 'gemini-3.5-flash-lite'])
    .refine((l) => l.every(isGeminiFreeTierModel), {
      message: `Fallback models must have verified free-tier access (${GEMINI_FREE_TIER_MODELS.join(', ')})`,
    }),

  visualProvider: z.enum(STUDIO_VISUAL_PROVIDERS).default('wikimedia'),
  visualCredentialId: z.string().max(64).nullable().default(null),
  allowPhotos: z.boolean().default(true),

  voiceProvider: z.enum(['piper', 'demo', 'google_tts']).default('piper'),
  voiceCredentialId: z.string().max(64).nullable().default(null),
  piperVoice: z.string().max(80).default(''),
  speakingRate: z.number().min(0.5).max(2).default(1),
  voiceVolume: z.number().min(0.1).max(3).default(1),

  subtitles: z.boolean().default(true),
  music: z.boolean().default(true),
  musicVolume: z.number().min(0).max(1).default(0.15),
  thumbnail: z.boolean().default(true),

  publish: z.boolean().default(true),
  youtubeCredentialId: z.string().max(64).nullable().default(null),
  privacy: z.enum(['private', 'unlisted', 'public']).default('private'),
  requireApproval: z.boolean().default(true),

  schedule: studioScheduleSchema.nullable().default(null),
  maxCostPerExecution: z.number().nonnegative().nullable().default(null),
  timezone: z.string().min(1).max(64).default('UTC'),
});
export type StudioConfig = z.infer<typeof studioConfigSchema>;
export type StudioSchedule = z.infer<typeof studioScheduleSchema>;

export function defaultStudioConfig(overrides: Partial<StudioConfig> = {}): StudioConfig {
  return studioConfigSchema.parse({ name: 'New video', topic: 'How AI is changing everyday work', ...overrides });
}

/** Node ids of a pipeline built here (existing workflows keep their own ids; nodes are matched by type). */
const CHAIN = [
  ['trigger', 'trigger.manual'],
  ['prompt', 'input.prompt'],
  ['gemini', 'ai.gemini'],
  ['video', 'video.generate'],
  ['voiceover', 'audio.voiceover'],
  ['subtitles', 'video.subtitles'],
  ['music', 'audio.music'],
  ['render', 'video.render'],
  ['thumbnail', 'video.thumbnail'],
  ['approval', 'logic.approval'],
  ['youtube', 'publish.youtube'],
  ['published', 'output.published'],
] as const;

/** Node types a workflow must contain (once) to be edited with the simplified form. */
const REQUIRED_TYPES = ['input.prompt', 'ai.gemini', 'video.generate', 'audio.voiceover', 'video.render'];
const TRIGGERS = new Set(['trigger.manual', 'trigger.schedule']);

type Node = WorkflowDefinition['nodes'][number];
type Cfg = Record<string, unknown>;

function emptyPipeline(timezone: string): WorkflowDefinition {
  const nodes: Node[] = CHAIN.map(([id, type], i) => ({
    id,
    type,
    position: { x: (i % 4) * 330, y: Math.floor(i / 4) * 200 },
    data: { config: defaultNodeConfig(type), credentialId: null },
  }));
  const edges = CHAIN.slice(1).map(([id], i) => ({
    id: `e-${CHAIN[i]![0]}-${id}`,
    source: CHAIN[i]![0],
    target: id,
    sourceHandle: null,
    targetHandle: null,
  }));
  return { nodes, edges, settings: { overlapPolicy: 'skip', timezone, maxCostPerExecution: null, executionTimeoutMinutes: 120 } };
}

const byType = (def: WorkflowDefinition, type: string) => def.nodes.filter((n) => n.type === type);

/** True when the workflow can be shown and edited with the simplified form (one node of each core type, one trigger). */
export function isStudioWorkflow(def: WorkflowDefinition): boolean {
  return REQUIRED_TYPES.every((t) => byType(def, t).length === 1) && def.nodes.filter((n) => TRIGGERS.has(n.type)).length === 1;
}

/**
 * Write a studio configuration into a workflow definition. With `base` (an existing workflow) only the
 * relevant node settings change; node ids, positions, other nodes and advanced settings are kept.
 * Without `base` a new standard pipeline is created.
 */
export function applyStudioConfig(input: StudioConfig, base?: WorkflowDefinition): WorkflowDefinition {
  const c = studioConfigSchema.parse(input);
  const def: WorkflowDefinition = structuredClone(base && isStudioWorkflow(base) ? base : emptyPipeline(c.timezone));
  const set = (type: string, patch: Cfg, extra: { credentialId?: string | null; disabled?: boolean } = {}) => {
    for (const n of byType(def, type)) {
      n.data = {
        ...n.data,
        config: { ...defaultNodeConfig(type), ...(n.data.config ?? {}), ...patch },
        ...('credentialId' in extra ? { credentialId: extra.credentialId ?? null } : {}),
        ...('disabled' in extra ? { disabled: extra.disabled } : {}),
      };
    }
  };

  // Trigger: a schedule makes it an automation; otherwise it runs when started (Generate Video / Run now).
  const trigger = def.nodes.find((n) => TRIGGERS.has(n.type))!;
  if (c.schedule) {
    const keep = trigger.type === 'trigger.schedule' ? (trigger.data.config ?? {}) : {};
    trigger.type = 'trigger.schedule';
    trigger.data = {
      ...trigger.data,
      disabled: false,
      config: {
        ...defaultNodeConfig('trigger.schedule'),
        ...keep,
        mode: 'interval',
        interval: c.schedule.interval,
        intervalUnit: c.schedule.unit,
        timezone: c.schedule.timezone,
        startDate: c.schedule.startDate,
        enabled: true,
      },
    };
  } else if (trigger.type !== 'trigger.manual') {
    trigger.type = 'trigger.manual';
    trigger.data = { ...trigger.data, disabled: false, config: defaultNodeConfig('trigger.manual') };
  }

  set('input.prompt', {
    topic: c.topic,
    prompt: c.prompt.trim() || DEFAULT_STUDIO_PROMPT,
    promptTemplateId: c.promptTemplateId,
    targetAudience: c.targetAudience,
    callToAction: c.callToAction,
    language: c.language,
    durationSeconds: c.durationSeconds,
    videoFormat: c.aspectRatio,
    // With a template its topics rotate; otherwise the topic above is always used.
    topicRotation: c.promptTemplateId ? 'sequential' : 'none',
  });
  set(
    'ai.gemini',
    { model: c.geminiModel, fallbackModels: c.geminiFallbackModels.filter((m) => m !== c.geminiModel) },
    { credentialId: c.geminiCredentialId },
  );
  set(
    'video.generate',
    { provider: c.visualProvider, resolution: c.resolution, wikimediaAllowImages: c.allowPhotos, libraryAllowImages: c.allowPhotos },
    { credentialId: c.visualCredentialId },
  );
  set(
    'audio.voiceover',
    {
      provider: c.voiceProvider,
      piperVoice: c.piperVoice,
      speakingRate: c.speakingRate,
      voiceVolume: c.voiceVolume,
      languageCode: c.language,
    },
    { credentialId: c.voiceCredentialId },
  );
  set('video.subtitles', {}, { disabled: !c.subtitles });
  set('audio.music', { volume: c.musicVolume }, { disabled: !c.music });
  set('video.thumbnail', { titleText: c.title.trim() || '{{content.title}}' }, { disabled: !c.thumbnail });
  set('logic.approval', { requireApproval: c.requireApproval }, { disabled: false });
  set(
    'publish.youtube',
    { privacyStatus: c.privacy, title: c.title.trim() || '{{content.title}}', uploadThumbnail: c.thumbnail },
    { credentialId: c.youtubeCredentialId, disabled: !c.publish },
  );
  def.settings = { ...def.settings, timezone: c.timezone, maxCostPerExecution: c.maxCostPerExecution };
  return def;
}

/** Read the simplified configuration back from a workflow, or null when it needs the advanced builder. */
export function readStudioConfig(def: WorkflowDefinition, name: string): StudioConfig | null {
  if (!isStudioWorkflow(def)) return null;
  const one = (type: string) => byType(def, type)[0];
  const cfg = (type: string): Cfg => ({ ...defaultNodeConfig(type), ...(one(type)?.data.config ?? {}) });
  const trigger = def.nodes.find((n) => TRIGGERS.has(n.type))!;
  const t = trigger.data.config ?? {};
  const prompt = cfg('input.prompt');
  const gemini = cfg('ai.gemini');
  const video = cfg('video.generate');
  const voice = cfg('audio.voiceover');
  const music = cfg('audio.music');
  const yt = cfg('publish.youtube');
  const approval = cfg('logic.approval');
  const title = typeof yt.title === 'string' && yt.title !== '{{content.title}}' ? yt.title : '';
  const promptText = typeof prompt.prompt === 'string' && prompt.prompt !== DEFAULT_STUDIO_PROMPT ? prompt.prompt : '';
  const raw = {
    name,
    topic: String(prompt.topic || 'Untitled topic'),
    prompt: promptText,
    title,
    promptTemplateId: prompt.promptTemplateId ?? null,
    targetAudience: prompt.targetAudience,
    callToAction: prompt.callToAction,
    language: prompt.language,
    durationSeconds: Math.min(600, Number(prompt.durationSeconds)),
    aspectRatio: prompt.videoFormat === '9:16' ? '9:16' : '16:9',
    resolution: video.resolution,
    geminiCredentialId: one('ai.gemini')?.data.credentialId ?? null,
    geminiModel: gemini.model,
    geminiFallbackModels: (gemini.fallbackModels as string[] | undefined)?.filter(isGeminiFreeTierModel) ?? [],
    visualProvider: (STUDIO_VISUAL_PROVIDERS as readonly string[]).includes(String(video.provider)) ? video.provider : 'demo',
    visualCredentialId: one('video.generate')?.data.credentialId ?? null,
    allowPhotos: video.provider === 'local_library' ? video.libraryAllowImages : video.wikimediaAllowImages,
    voiceProvider: voice.provider,
    voiceCredentialId: one('audio.voiceover')?.data.credentialId ?? null,
    piperVoice: voice.piperVoice,
    speakingRate: Math.min(2, Math.max(0.5, Number(voice.speakingRate))),
    voiceVolume: voice.voiceVolume,
    subtitles: Boolean(one('video.subtitles')) && !one('video.subtitles')?.data.disabled,
    music: Boolean(one('audio.music')) && !one('audio.music')?.data.disabled && music.source !== 'none',
    musicVolume: music.volume,
    thumbnail: Boolean(one('video.thumbnail')) && !one('video.thumbnail')?.data.disabled,
    publish: Boolean(one('publish.youtube')) && !one('publish.youtube')?.data.disabled,
    youtubeCredentialId: one('publish.youtube')?.data.credentialId ?? null,
    privacy: yt.privacyStatus,
    requireApproval: Boolean(one('logic.approval')) && !one('logic.approval')?.data.disabled && Boolean(approval.requireApproval),
    schedule:
      trigger.type === 'trigger.schedule' && t.mode !== 'cron'
        ? {
            interval: Number(t.interval ?? 6),
            unit: t.intervalUnit ?? 'hours',
            timezone: t.timezone ?? def.settings.timezone,
            startDate: t.startDate ?? null,
          }
        : null,
    maxCostPerExecution: def.settings.maxCostPerExecution ?? null,
    timezone: def.settings.timezone,
  };
  const parsed = studioConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export interface AutomationInfo {
  studio: boolean;
  /** Has an enabled Schedule Trigger. */
  hasSchedule: boolean;
  /** The schedule trigger's settings (shown also while the automation is paused). */
  scheduleTrigger: { mode: string; interval: number | null; unit: string | null; cron: string | null; timezone: string | null } | null;
  /** An enabled YouTube node uploads publicly (activation needs a typed confirmation). */
  publicUpload: boolean;
}

/** Summary used by the workflow list and the Automation page. */
export function automationInfo(def: WorkflowDefinition): AutomationInfo {
  const trigger = def.nodes.find((n) => n.type === 'trigger.schedule' && !n.data.disabled);
  const t = (trigger?.data.config ?? {}) as Cfg;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    studio: isStudioWorkflow(def),
    hasSchedule: !!trigger,
    scheduleTrigger: trigger
      ? {
          mode: str(t.mode) ?? 'interval',
          interval: typeof t.interval === 'number' ? t.interval : null,
          unit: str(t.intervalUnit),
          cron: str(t.cron),
          timezone: str(t.timezone) ?? def.settings.timezone,
        }
      : null,
    publicUpload: def.nodes.some((n) => n.type === 'publish.youtube' && !n.data.disabled && n.data.config?.privacyStatus === 'public'),
  };
}

/** Human description of an interval schedule, e.g. "Every 6 hours". */
export function describeInterval(interval: number | null, unit: string | null): string {
  if (!interval || !unit) return 'Custom schedule';
  const preset = STUDIO_INTERVAL_PRESETS.find((p) => p.interval === interval && p.unit === unit);
  if (preset) return preset.label;
  return `Every ${interval} ${interval === 1 ? unit.replace(/s$/, '') : unit}`;
}

/** The preset that matches a schedule, or 'custom'. */
export function schedulePreset(s: Pick<StudioSchedule, 'interval' | 'unit'> | null): string {
  if (!s) return 'none';
  return STUDIO_INTERVAL_PRESETS.find((p) => p.interval === s.interval && p.unit === s.unit)?.value ?? 'custom';
}

/** Production stages shown in the progress timeline, mapped to the node types that perform them. */
export const STUDIO_STAGES = [
  { id: 'prompt', label: 'Prompt received', types: ['trigger.manual', 'trigger.schedule', 'trigger.webhook', 'input.prompt'] },
  { id: 'script', label: 'Gemini script generation', types: ['ai.gemini'] },
  { id: 'media', label: 'Search and download visual media', types: ['video.generate'] },
  { id: 'voice', label: 'Generate voiceover', types: ['audio.voiceover'] },
  { id: 'subtitles', label: 'Generate subtitles', types: ['video.subtitles'] },
  { id: 'music', label: 'Add background music', types: ['audio.music'] },
  { id: 'render', label: 'FFmpeg rendering', types: ['video.render'] },
  { id: 'thumbnail', label: 'Thumbnail generation', types: ['video.thumbnail'] },
  { id: 'approval', label: 'Approval', types: ['logic.approval'] },
  { id: 'upload', label: 'YouTube upload', types: ['publish.youtube'] },
  { id: 'done', label: 'Completed', types: ['output.published'] },
] as const;
