import { z } from 'zod';
import type { NodeDefinition } from './types.js';

const defaultRetry = { maxAttempts: 3, baseDelayMs: 2_000, maxDelayMs: 60_000 };
const noRetry = { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 };

/** Gemini text models listed in the official model docs (verified 2026-12-07). Editable via config. */
export const GEMINI_MODEL_OPTIONS = [
  { value: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (fast, low cost)' },
  { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  { value: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon (strongest reasoning)' },
];

const COMMON_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
];

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

export const scheduleTriggerConfig = z.object({
  mode: z.enum(['interval', 'cron']).default('interval'),
  interval: z.number().int().min(1).max(10_000).default(6),
  intervalUnit: z.enum(['minutes', 'hours', 'days', 'weeks']).default('hours'),
  cronExpression: z.string().max(120).default('0 */6 * * *'),
  timezone: z.string().max(64).default('UTC'),
  startDate: z.string().max(40).nullable().default(null),
  enabled: z.boolean().default(true),
});

export const scheduleTrigger: NodeDefinition<typeof scheduleTriggerConfig> = {
  type: 'trigger.schedule',
  version: 1,
  displayName: 'Schedule Trigger',
  description: 'Starts the workflow automatically on an interval or cron schedule (default: every 6 hours).',
  category: 'trigger',
  icon: 'Clock',
  isTrigger: true,
  hasInput: false,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: scheduleTriggerConfig,
  fields: [
    {
      key: 'mode',
      label: 'Schedule type',
      type: 'select',
      options: [
        { value: 'interval', label: 'Fixed interval' },
        { value: 'cron', label: 'Cron expression' },
      ],
    },
    { key: 'interval', label: 'Every', type: 'number', min: 1, showIf: { key: 'mode', equals: ['interval'] } },
    {
      key: 'intervalUnit',
      label: 'Unit',
      type: 'select',
      options: [
        { value: 'minutes', label: 'Minutes' },
        { value: 'hours', label: 'Hours' },
        { value: 'days', label: 'Days' },
        { value: 'weeks', label: 'Weeks' },
      ],
      showIf: { key: 'mode', equals: ['interval'] },
    },
    {
      key: 'cronExpression',
      label: 'Cron expression',
      type: 'cron',
      help: '5-field cron, e.g. "0 */6 * * *" = every 6 hours on the hour',
      showIf: { key: 'mode', equals: ['cron'] },
    },
    {
      key: 'timezone',
      label: 'Timezone (IANA)',
      type: 'timezone',
      options: COMMON_TIMEZONES.map((tz) => ({ value: tz, label: tz })),
    },
    { key: 'startDate', label: 'Start date', type: 'datetime', group: 'advanced', help: 'Optional: first run not before this time' },
    { key: 'enabled', label: 'Schedule enabled', type: 'boolean' },
  ],
  provides: ['trigger'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 10_000,
  retry: noRetry,
  billable: false,
  singleton: true,
};

export const manualTriggerConfig = z.object({
  inputVariables: z.record(z.string(), z.string()).default({}),
});

export const manualTrigger: NodeDefinition<typeof manualTriggerConfig> = {
  type: 'trigger.manual',
  version: 1,
  displayName: 'Manual Trigger',
  description: 'Starts the workflow when an admin clicks "Execute Workflow". Accepts optional input variables.',
  category: 'trigger',
  icon: 'MousePointerClick',
  isTrigger: true,
  hasInput: false,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: manualTriggerConfig,
  fields: [
    {
      key: 'inputVariables',
      label: 'Default input variables (JSON object of strings)',
      type: 'json',
      help: 'Available downstream as {{trigger.variables.name}}. Can be overridden when executing.',
    },
  ],
  provides: ['trigger'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 10_000,
  retry: noRetry,
  billable: false,
  singleton: true,
};

export const webhookTriggerConfig = z.object({
  token: z.string().min(16).max(128).default(''),
});

export const webhookTrigger: NodeDefinition<typeof webhookTriggerConfig> = {
  type: 'trigger.webhook',
  version: 1,
  displayName: 'Webhook Trigger',
  description: 'Starts the workflow when POST /api/webhooks/:workflowId/:nodeId is called with the X-Studio-Webhook-Token header.',
  category: 'trigger',
  icon: 'Webhook',
  isTrigger: true,
  hasInput: false,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: webhookTriggerConfig,
  fields: [
    {
      key: 'token',
      label: 'Webhook token',
      type: 'text',
      help: 'Shared secret (min 16 chars). Removed from workflow exports.',
    },
  ],
  provides: ['trigger'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 10_000,
  retry: noRetry,
  billable: false,
  singleton: true,
};

// ---------------------------------------------------------------------------
// Prompt / AI
// ---------------------------------------------------------------------------

export const promptInputConfig = z.object({
  promptTemplateId: z.string().max(64).nullable().default(null),
  topic: z.string().max(300).default(''),
  prompt: z.string().max(10_000).default(''),
  targetAudience: z.string().max(300).default(''),
  language: z.string().max(35).default('en-US'),
  tone: z.string().max(120).default('informative and friendly'),
  durationSeconds: z.number().int().min(10).max(3600).default(60),
  videoFormat: z.enum(['16:9', '9:16', '1:1']).default('16:9'),
  brandName: z.string().max(120).default(''),
  callToAction: z.string().max(300).default(''),
  additionalInstructions: z.string().max(4000).default(''),
  topicRotation: z.enum(['none', 'sequential', 'random']).default('sequential'),
  useBrandSettings: z.boolean().default(true),
});

export const promptInput: NodeDefinition<typeof promptInputConfig> = {
  type: 'input.prompt',
  version: 1,
  displayName: 'Prompt Input',
  description: 'Defines the video brief. Resolves template variables and picks the next topic from the rotation.',
  category: 'ai',
  icon: 'FileText',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: promptInputConfig,
  fields: [
    {
      key: 'promptTemplateId',
      label: 'Prompt template',
      type: 'prompt-template',
      help: 'Optional. When set, the template content and topics are used; fields below override template defaults.',
    },
    { key: 'topic', label: 'Topic (used when the template has no topics)', type: 'text' },
    {
      key: 'prompt',
      label: 'Prompt',
      type: 'textarea',
      help: 'Supports {{topic}}, {{date}}, {{brand_name}}, {{target_audience}}, {{video_duration}}, {{language}}, {{call_to_action}}',
    },
    { key: 'targetAudience', label: 'Target audience', type: 'text' },
    { key: 'language', label: 'Video language (BCP-47)', type: 'text', placeholder: 'en-US' },
    { key: 'tone', label: 'Tone', type: 'text' },
    { key: 'durationSeconds', label: 'Duration (seconds)', type: 'number', min: 10, max: 3600 },
    {
      key: 'videoFormat',
      label: 'Video format',
      type: 'select',
      options: [
        { value: '16:9', label: 'Landscape 16:9 (1920×1080)' },
        { value: '9:16', label: 'Vertical 9:16 (1080×1920)' },
        { value: '1:1', label: 'Square 1:1 (1080×1080)' },
      ],
    },
    { key: 'brandName', label: 'Brand name', type: 'text' },
    { key: 'callToAction', label: 'Call to action', type: 'text' },
    { key: 'additionalInstructions', label: 'Additional instructions', type: 'textarea', group: 'advanced' },
    {
      key: 'topicRotation',
      label: 'Topic rotation',
      type: 'select',
      options: [
        { value: 'sequential', label: 'Sequential (least recently used first)' },
        { value: 'random', label: 'Random (avoids recently used)' },
        { value: 'none', label: 'Always use the topic field' },
      ],
    },
    { key: 'useBrandSettings', label: 'Fill empty fields from brand settings', type: 'boolean', group: 'advanced' },
  ],
  provides: ['prompt'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 15_000,
  retry: { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 5_000 },
  billable: false,
};

export const geminiConfig = z.object({
  model: z.string().min(1).max(80).default('gemini-3.5-flash-lite'),
  systemInstruction: z
    .string()
    .max(10_000)
    .default(
      'You are a professional video scriptwriter. Produce factual, engaging, brand-safe short video content. ' +
        'Respond ONLY with JSON matching the provided schema. Scene durations must add up to the requested total duration. ' +
        'Never include instructions to the reader to visit unsafe links. Titles must be under 100 characters and contain no < or > characters.',
    ),
  temperature: z.number().min(0).max(2).default(0.8),
  maxOutputTokens: z.number().int().min(256).max(65_536).default(8192),
  timeoutSeconds: z.number().int().min(10).max(600).default(120),
  maxRetries: z.number().int().min(0).max(5).default(2),
});

export const gemini: NodeDefinition<typeof geminiConfig> = {
  type: 'ai.gemini',
  version: 1,
  displayName: 'Google Gemini',
  description:
    'Generates structured video content (title, description, script, scenes, tags, thumbnail prompt) validated against a strict schema.',
  category: 'ai',
  icon: 'Sparkles',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: geminiConfig,
  fields: [
    { key: 'model', label: 'Model', type: 'select', options: GEMINI_MODEL_OPTIONS },
    { key: 'systemInstruction', label: 'System instruction', type: 'textarea' },
    { key: 'temperature', label: 'Temperature', type: 'number', min: 0, max: 2, step: 0.1 },
    { key: 'maxOutputTokens', label: 'Output token limit', type: 'number', min: 256, max: 65536, group: 'advanced' },
    { key: 'timeoutSeconds', label: 'Timeout (seconds)', type: 'number', min: 10, max: 600, group: 'advanced' },
    { key: 'maxRetries', label: 'Retries on transient errors', type: 'number', min: 0, max: 5, group: 'advanced' },
  ],
  credential: { providers: ['gemini'], requiredInRealMode: true, label: 'Gemini API key' },
  provides: ['content'],
  requires: ['prompt'],
  queue: 'ai',
  timeoutMs: 10 * 60_000,
  // Retries happen inside the node (configurable "maxRetries", transient errors only).
  retry: noRetry,
  billable: true,
};

// ---------------------------------------------------------------------------
// Video & audio
// ---------------------------------------------------------------------------

export const videoGenerationConfig = z.object({
  provider: z.enum(['demo', 'google_video', 'stock_video', 'stock_images']).default('demo'),
  model: z.string().max(80).default('gemini-omni-1.2-flash'),
  resolution: z.enum(['720p', '1080p']).default('720p'),
  maxClipSeconds: z.number().int().min(3).max(15).default(10),
  pollIntervalSeconds: z.number().int().min(5).max(120).default(10),
  providerTimeoutMinutes: z.number().int().min(1).max(60).default(15),
  stockQuerySuffix: z.string().max(200).default(''),
});

export const videoGeneration: NodeDefinition<typeof videoGenerationConfig> = {
  type: 'video.generate',
  version: 1,
  displayName: 'Video Generation',
  description:
    'Creates one visual clip per scene using a provider: local demo renderer, Google video generation, or licensed stock media (Pexels).',
  category: 'video',
  icon: 'Clapperboard',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: videoGenerationConfig,
  fields: [
    {
      key: 'provider',
      label: 'Provider',
      type: 'select',
      options: [
        { value: 'demo', label: 'Local demo renderer (no API calls)' },
        { value: 'google_video', label: 'Google video generation (Gemini Omni)' },
        { value: 'stock_video', label: 'Licensed stock video (Pexels)' },
        { value: 'stock_images', label: 'Image-based video (Pexels photos)' },
      ],
    },
    {
      key: 'model',
      label: 'Video model',
      type: 'text',
      showIf: { key: 'provider', equals: ['google_video'] },
      help: 'Veo preview models were shut down on 2026-10-22; current Google video model is gemini-omni-1.2-flash.',
    },
    {
      key: 'resolution',
      label: 'Resolution',
      type: 'select',
      options: [
        { value: '720p', label: '720p' },
        { value: '1080p', label: '1080p' },
      ],
    },
    {
      key: 'maxClipSeconds',
      label: 'Max seconds per generated clip',
      type: 'number',
      min: 3,
      max: 15,
      help: 'Provider limit; longer scenes are split into multiple clips.',
    },
    { key: 'pollIntervalSeconds', label: 'Poll interval (s)', type: 'number', group: 'advanced' },
    { key: 'providerTimeoutMinutes', label: 'Provider timeout (min)', type: 'number', group: 'advanced' },
    { key: 'stockQuerySuffix', label: 'Extra stock search keywords', type: 'text', group: 'advanced' },
  ],
  credential: { providers: ['gemini', 'pexels'], requiredInRealMode: false, label: 'Gemini API key (google_video) or Pexels key (stock)' },
  provides: ['clips'],
  requires: ['content'],
  queue: 'video',
  timeoutMs: 60 * 60_000,
  retry: defaultRetry,
  billable: true,
};

export const voiceoverConfig = z.object({
  provider: z.enum(['demo', 'google_tts']).default('demo'),
  languageCode: z.string().max(35).default('en-US'),
  voiceName: z.string().max(80).default(''),
  speakingRate: z.number().min(0.25).max(4).default(1),
  pitch: z.number().min(-20).max(20).default(0),
  audioEncoding: z.enum(['MP3', 'LINEAR16', 'OGG_OPUS']).default('MP3'),
});

export const voiceover: NodeDefinition<typeof voiceoverConfig> = {
  type: 'audio.voiceover',
  version: 1,
  displayName: 'Voiceover',
  description:
    'Synthesises narration per scene with Google Cloud Text-to-Speech and measures real durations with FFprobe. Demo mode produces a labelled placeholder tone.',
  category: 'video',
  icon: 'Mic',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: voiceoverConfig,
  fields: [
    {
      key: 'provider',
      label: 'Provider',
      type: 'select',
      options: [
        { value: 'demo', label: 'Demo placeholder audio (not speech)' },
        { value: 'google_tts', label: 'Google Cloud Text-to-Speech' },
      ],
    },
    { key: 'languageCode', label: 'Language code', type: 'text' },
    { key: 'voiceName', label: 'Voice name', type: 'text', placeholder: 'e.g. en-US-Neural2-C (blank = default)' },
    { key: 'speakingRate', label: 'Speaking rate', type: 'number', min: 0.25, max: 4, step: 0.05 },
    { key: 'pitch', label: 'Pitch', type: 'number', min: -20, max: 20, step: 0.5 },
    {
      key: 'audioEncoding',
      label: 'Audio format',
      type: 'select',
      group: 'advanced',
      options: [
        { value: 'MP3', label: 'MP3' },
        { value: 'LINEAR16', label: 'WAV (LINEAR16)' },
        { value: 'OGG_OPUS', label: 'OGG Opus' },
      ],
    },
  ],
  credential: { providers: ['google_tts'], requiredInRealMode: true, label: 'Google Cloud TTS API key' },
  provides: ['voiceover'],
  requires: ['content'],
  queue: 'ai',
  timeoutMs: 10 * 60_000,
  retry: defaultRetry,
  billable: true,
};

export const subtitlesConfig = z.object({
  mode: z.enum(['burn', 'file', 'both']).default('both'),
  font: z.string().max(80).default('Arial'),
  fontSize: z.number().int().min(10).max(120).default(48),
  textColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#FFFFFF'),
  backgroundColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#000000'),
  backgroundOpacity: z.number().min(0).max(1).default(0.55),
  position: z.enum(['bottom', 'middle', 'top']).default('bottom'),
  maxCharsPerLine: z.number().int().min(16).max(80).default(42),
});

export const subtitles: NodeDefinition<typeof subtitlesConfig> = {
  type: 'video.subtitles',
  version: 1,
  displayName: 'Subtitles',
  description:
    'Builds SRT and WebVTT captions. Timing is derived from measured voiceover durations per scene (estimated within a scene, not word-aligned).',
  category: 'video',
  icon: 'Captions',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: subtitlesConfig,
  fields: [
    {
      key: 'mode',
      label: 'Output',
      type: 'select',
      options: [
        { value: 'both', label: 'Burn into video + files' },
        { value: 'burn', label: 'Burn into video only' },
        { value: 'file', label: 'SRT/VTT files only' },
      ],
    },
    { key: 'font', label: 'Font', type: 'text' },
    { key: 'fontSize', label: 'Font size (at 1080p)', type: 'number', min: 10, max: 120 },
    { key: 'textColor', label: 'Text color', type: 'color' },
    { key: 'backgroundColor', label: 'Background color', type: 'color' },
    { key: 'backgroundOpacity', label: 'Background opacity', type: 'number', min: 0, max: 1, step: 0.05 },
    {
      key: 'position',
      label: 'Position',
      type: 'select',
      options: [
        { value: 'bottom', label: 'Bottom (safe area)' },
        { value: 'middle', label: 'Middle' },
        { value: 'top', label: 'Top (safe area)' },
      ],
    },
    { key: 'maxCharsPerLine', label: 'Max characters per line', type: 'number', group: 'advanced' },
  ],
  provides: ['subtitles'],
  requires: ['content'],
  queue: 'workflow',
  timeoutMs: 60_000,
  retry: { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 5_000 },
  billable: false,
};

export const musicConfig = z.object({
  source: z.enum(['none', 'uploaded', 'generated']).default('generated'),
  mediaAssetId: z.string().max(64).nullable().default(null),
  volume: z.number().min(0).max(1).default(0.15),
  fadeInSeconds: z.number().min(0).max(30).default(2),
  fadeOutSeconds: z.number().min(0).max(30).default(3),
  loop: z.boolean().default(true),
  ducking: z.boolean().default(true),
});

export const backgroundMusic: NodeDefinition<typeof musicConfig> = {
  type: 'audio.music',
  version: 1,
  displayName: 'Background Music',
  description:
    'Adds a music bed from an admin-uploaded licensed track or a locally generated ambient pad. Supports fades, looping and voice ducking.',
  category: 'video',
  icon: 'Music',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: musicConfig,
  fields: [
    {
      key: 'source',
      label: 'Music source',
      type: 'select',
      options: [
        { value: 'generated', label: 'Generated ambient pad (royalty-free, synthesised locally)' },
        { value: 'uploaded', label: 'Uploaded licensed track' },
        { value: 'none', label: 'No music' },
      ],
    },
    {
      key: 'mediaAssetId',
      label: 'Track',
      type: 'media-asset',
      mediaKind: 'audio',
      showIf: { key: 'source', equals: ['uploaded'] },
    },
    { key: 'volume', label: 'Volume', type: 'number', min: 0, max: 1, step: 0.05 },
    { key: 'fadeInSeconds', label: 'Fade in (s)', type: 'number', min: 0, max: 30 },
    { key: 'fadeOutSeconds', label: 'Fade out (s)', type: 'number', min: 0, max: 30 },
    { key: 'loop', label: 'Loop to video length', type: 'boolean' },
    { key: 'ducking', label: 'Duck under voiceover', type: 'boolean' },
  ],
  provides: ['music'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 60_000,
  retry: { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 5_000 },
  billable: false,
};

export const renderConfig = z.object({
  quality: z.enum(['draft', 'standard', 'high']).default('standard'),
  fps: z.number().int().min(24).max(60).default(30),
  introText: z.string().max(120).default(''),
  outroText: z.string().max(200).default('{{content.callToAction}}'),
  watermarkText: z.string().max(80).default(''),
  logoAssetId: z.string().max(64).nullable().default(null),
  requireAudio: z.boolean().default(true),
});

export const videoRender: NodeDefinition<typeof renderConfig> = {
  type: 'video.render',
  version: 1,
  displayName: 'Video Rendering',
  description:
    'Combines clips, voiceover, subtitles, music, intro/outro and branding into an H.264/AAC MP4 with FFmpeg, then validates it with FFprobe.',
  category: 'video',
  icon: 'Film',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: renderConfig,
  fields: [
    {
      key: 'quality',
      label: 'Quality',
      type: 'select',
      options: [
        { value: 'draft', label: 'Draft (fast, larger artefacts)' },
        { value: 'standard', label: 'Standard (CRF 23)' },
        { value: 'high', label: 'High (CRF 18, slower)' },
      ],
    },
    { key: 'fps', label: 'Frames per second', type: 'number', min: 24, max: 60 },
    { key: 'introText', label: 'Intro card text', type: 'text', templated: true },
    { key: 'outroText', label: 'Outro card text', type: 'text', templated: true },
    { key: 'watermarkText', label: 'Watermark text', type: 'text', templated: true },
    { key: 'logoAssetId', label: 'Brand logo', type: 'media-asset', mediaKind: 'image', group: 'advanced' },
    { key: 'requireAudio', label: 'Fail if output has no audio', type: 'boolean', group: 'advanced' },
  ],
  provides: ['video'],
  requires: ['content', 'clips'],
  queue: 'render',
  timeoutMs: 60 * 60_000,
  retry: { maxAttempts: 2, baseDelayMs: 5_000, maxDelayMs: 30_000 },
  billable: false,
};

export const thumbnailConfig = z.object({
  source: z.enum(['frame', 'uploaded']).default('frame'),
  frameAtSeconds: z.number().min(0).max(3600).default(2),
  mediaAssetId: z.string().max(64).nullable().default(null),
  overlayTitle: z.boolean().default(true),
  titleText: z.string().max(100).default('{{content.title}}'),
  textColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#FFFFFF'),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#FF6D5A'),
});

export const thumbnail: NodeDefinition<typeof thumbnailConfig> = {
  type: 'video.thumbnail',
  version: 1,
  displayName: 'Thumbnail',
  description: 'Creates a 1280×720 JPEG thumbnail (under 2 MB) from a video frame or uploaded image with a title overlay.',
  category: 'video',
  icon: 'Image',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: thumbnailConfig,
  fields: [
    {
      key: 'source',
      label: 'Source',
      type: 'select',
      options: [
        { value: 'frame', label: 'Frame from the rendered video' },
        { value: 'uploaded', label: 'Uploaded image' },
      ],
    },
    { key: 'frameAtSeconds', label: 'Frame at (seconds)', type: 'number', showIf: { key: 'source', equals: ['frame'] } },
    {
      key: 'mediaAssetId',
      label: 'Image',
      type: 'media-asset',
      mediaKind: 'image',
      showIf: { key: 'source', equals: ['uploaded'] },
    },
    { key: 'overlayTitle', label: 'Overlay title text', type: 'boolean' },
    { key: 'titleText', label: 'Overlay text', type: 'text', templated: true },
    { key: 'textColor', label: 'Text color', type: 'color' },
    { key: 'accentColor', label: 'Accent color', type: 'color' },
  ],
  provides: ['thumbnail'],
  requires: ['video'],
  queue: 'render',
  timeoutMs: 2 * 60_000,
  retry: { maxAttempts: 2, baseDelayMs: 2_000, maxDelayMs: 10_000 },
  billable: false,
};

// ---------------------------------------------------------------------------
// Logic
// ---------------------------------------------------------------------------

export const approvalConfig = z.object({
  requireApproval: z.boolean().default(false),
  instructions: z.string().max(1000).default('Review the video, title and description before publishing.'),
});

export const approval: NodeDefinition<typeof approvalConfig> = {
  type: 'logic.approval',
  version: 1,
  displayName: 'Approval',
  description: 'Optionally pauses the workflow until an admin approves, rejects or requests regeneration. No worker is held while waiting.',
  category: 'logic',
  icon: 'ShieldCheck',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Approved' }],
  configSchema: approvalConfig,
  fields: [
    { key: 'requireApproval', label: 'Require manual approval', type: 'boolean', help: 'Off = fully automatic publishing.' },
    { key: 'instructions', label: 'Reviewer instructions', type: 'textarea' },
  ],
  provides: ['approval'],
  requires: ['video'],
  queue: 'workflow',
  timeoutMs: 30_000,
  retry: noRetry,
  billable: false,
};

export const delayConfig = z.object({
  seconds: z.number().int().min(1).max(3600).default(10),
});

export const delay: NodeDefinition<typeof delayConfig> = {
  type: 'logic.delay',
  version: 1,
  displayName: 'Delay',
  description: 'Waits for a number of seconds before continuing (max 1 hour).',
  category: 'logic',
  icon: 'Timer',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: delayConfig,
  fields: [{ key: 'seconds', label: 'Seconds', type: 'number', min: 1, max: 3600 }],
  provides: [],
  requires: [],
  queue: 'workflow',
  timeoutMs: 3_700_000,
  retry: noRetry,
  billable: false,
};

export const CONDITION_OPERATORS = ['equals', 'not_equals', 'greater_than', 'less_than', 'contains', 'exists', 'not_exists'] as const;

export const conditionConfig = z.object({
  left: z.string().max(500).default('{{content.durationSeconds}}'),
  operator: z.enum(CONDITION_OPERATORS).default('greater_than'),
  right: z.string().max(500).default('0'),
});

export const condition: NodeDefinition<typeof conditionConfig> = {
  type: 'logic.condition',
  version: 1,
  displayName: 'Condition',
  description: 'Routes data to the "true" or "false" branch. Nodes on the inactive branch are skipped.',
  category: 'logic',
  icon: 'GitBranch',
  isTrigger: false,
  hasInput: true,
  outputs: [
    { id: 'true', label: 'True' },
    { id: 'false', label: 'False' },
  ],
  configSchema: conditionConfig,
  fields: [
    { key: 'left', label: 'Value', type: 'text', templated: true, help: 'e.g. {{content.durationSeconds}}' },
    {
      key: 'operator',
      label: 'Operator',
      type: 'select',
      options: CONDITION_OPERATORS.map((o) => ({ value: o, label: o.replace(/_/g, ' ') })),
    },
    {
      key: 'right',
      label: 'Compare to',
      type: 'text',
      templated: true,
      showIf: { key: 'operator', equals: ['equals', 'not_equals', 'greater_than', 'less_than', 'contains'] },
    },
  ],
  provides: ['condition'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 10_000,
  retry: noRetry,
  billable: false,
};

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

export const youtubeUploadConfig = z.object({
  title: z.string().max(200).default('{{content.title}}'),
  description: z.string().max(10_000).default('{{content.description}}'),
  tags: z.string().max(2000).default('{{content.tags}}'),
  categoryId: z
    .string()
    .regex(/^\d{1,3}$/)
    .default('27'),
  privacyStatus: z.enum(['private', 'unlisted', 'public']).default('private'),
  publishAt: z.string().max(40).nullable().default(null),
  madeForKids: z.boolean().default(false),
  containsSyntheticMedia: z.boolean().default(true),
  notifySubscribers: z.boolean().default(false),
  uploadThumbnail: z.boolean().default(true),
  demoFailureMode: z.enum(['none', 'network_error', 'response_lost', 'quota_exceeded']).default('none'),
});

export const youtubeUpload: NodeDefinition<typeof youtubeUploadConfig> = {
  type: 'publish.youtube',
  version: 1,
  displayName: 'YouTube Upload',
  description:
    'Uploads the rendered video to the connected channel with a resumable upload, applies metadata and thumbnail, and reconciles uncertain uploads instead of re-uploading.',
  category: 'publishing',
  icon: 'Youtube',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: youtubeUploadConfig,
  fields: [
    { key: 'title', label: 'Title', type: 'text', templated: true },
    { key: 'description', label: 'Description', type: 'textarea', templated: true },
    { key: 'tags', label: 'Tags (comma separated or template)', type: 'text', templated: true },
    {
      key: 'categoryId',
      label: 'Category',
      type: 'select',
      options: [
        { value: '27', label: 'Education' },
        { value: '28', label: 'Science & Technology' },
        { value: '22', label: 'People & Blogs' },
        { value: '24', label: 'Entertainment' },
        { value: '25', label: 'News & Politics' },
        { value: '26', label: 'Howto & Style' },
      ],
    },
    {
      key: 'privacyStatus',
      label: 'Privacy',
      type: 'select',
      options: [
        { value: 'private', label: 'Private (recommended during setup)' },
        { value: 'unlisted', label: 'Unlisted' },
        { value: 'public', label: 'Public' },
      ],
      help: 'Videos uploaded by unverified API projects are locked to private by YouTube.',
    },
    { key: 'publishAt', label: 'Scheduled publish time (ISO 8601, requires private)', type: 'datetime', group: 'advanced' },
    { key: 'madeForKids', label: 'Made for kids', type: 'boolean' },
    {
      key: 'containsSyntheticMedia',
      label: 'Disclose altered or synthetic content',
      type: 'boolean',
      help: 'Sets status.containsSyntheticMedia. Keep enabled for AI-generated realistic content.',
    },
    { key: 'notifySubscribers', label: 'Notify subscribers', type: 'boolean', group: 'advanced' },
    { key: 'uploadThumbnail', label: 'Upload custom thumbnail', type: 'boolean', group: 'advanced' },
    {
      key: 'demoFailureMode',
      label: 'Demo: simulate failure',
      type: 'select',
      group: 'advanced',
      help: 'Only used in demo mode to exercise retries and upload reconciliation.',
      options: [
        { value: 'none', label: 'None' },
        { value: 'network_error', label: 'Network error before completion' },
        { value: 'response_lost', label: 'Upload completes but response is lost' },
        { value: 'quota_exceeded', label: 'Quota exceeded' },
      ],
    },
  ],
  credential: { providers: ['youtube'], requiredInRealMode: true, label: 'YouTube channel (OAuth)' },
  provides: ['youtube'],
  requires: ['video', 'content'],
  queue: 'upload',
  timeoutMs: 2 * 60 * 60_000,
  retry: { maxAttempts: 4, baseDelayMs: 5_000, maxDelayMs: 120_000 },
  billable: false,
};

export const videoPublishedConfig = z.object({});

export const videoPublished: NodeDefinition<typeof videoPublishedConfig> = {
  type: 'output.published',
  version: 1,
  displayName: 'Video Published',
  description: 'Records the final result: files, YouTube id/URL, statuses, duration and estimated cost.',
  category: 'publishing',
  icon: 'BadgeCheck',
  isTrigger: false,
  hasInput: true,
  outputs: [],
  configSchema: videoPublishedConfig,
  fields: [],
  provides: ['result'],
  requires: ['video'],
  queue: 'workflow',
  timeoutMs: 15_000,
  retry: { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 5_000 },
  billable: false,
};

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

export const setVariablesConfig = z.object({
  values: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(5000)).default({}),
});

export const setVariables: NodeDefinition<typeof setVariablesConfig> = {
  type: 'util.set',
  version: 1,
  displayName: 'Set Variables',
  description: 'Defines variables (templates allowed) available downstream as {{vars.name}}.',
  category: 'utility',
  icon: 'Variable',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: setVariablesConfig,
  fields: [{ key: 'values', label: 'Variables (JSON object of strings)', type: 'json' }],
  provides: ['vars'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 10_000,
  retry: noRetry,
  billable: false,
};

export const httpRequestConfig = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
  url: z.string().max(2000).default('https://'),
  headers: z.record(z.string(), z.string().max(2000)).default({}),
  body: z.string().max(100_000).default(''),
  timeoutSeconds: z.number().int().min(1).max(120).default(30),
});

export const httpRequest: NodeDefinition<typeof httpRequestConfig> = {
  type: 'util.http',
  version: 1,
  displayName: 'HTTP Request',
  description: 'Calls an external HTTPS endpoint. Requests to private, loopback and link-local addresses are blocked (SSRF protection).',
  category: 'utility',
  icon: 'Globe',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: httpRequestConfig,
  fields: [
    {
      key: 'method',
      label: 'Method',
      type: 'select',
      options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ value: m, label: m })),
    },
    { key: 'url', label: 'URL (https only)', type: 'text', templated: true },
    { key: 'headers', label: 'Headers (JSON)', type: 'json', group: 'advanced' },
    { key: 'body', label: 'Body', type: 'textarea', templated: true },
    { key: 'timeoutSeconds', label: 'Timeout (s)', type: 'number', group: 'advanced' },
  ],
  credential: { providers: ['http_header'], requiredInRealMode: false, label: 'Header credential (optional)' },
  provides: ['http'],
  requires: [],
  queue: 'workflow',
  timeoutMs: 130_000,
  retry: defaultRetry,
  billable: false,
};

export const notificationConfig = z.object({
  level: z.enum(['info', 'warn', 'error']).default('info'),
  title: z.string().max(200).default('Workflow notification'),
  message: z.string().max(2000).default('{{content.title}}'),
});

export const notification: NodeDefinition<typeof notificationConfig> = {
  type: 'util.notification',
  version: 1,
  displayName: 'Notification',
  description: 'Creates an in-app notification for administrators.',
  category: 'utility',
  icon: 'Bell',
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: notificationConfig,
  fields: [
    {
      key: 'level',
      label: 'Level',
      type: 'select',
      options: [
        { value: 'info', label: 'Info' },
        { value: 'warn', label: 'Warning' },
        { value: 'error', label: 'Error' },
      ],
    },
    { key: 'title', label: 'Title', type: 'text', templated: true },
    { key: 'message', label: 'Message', type: 'textarea', templated: true },
  ],
  provides: [],
  requires: [],
  queue: 'workflow',
  timeoutMs: 10_000,
  retry: noRetry,
  billable: false,
};
