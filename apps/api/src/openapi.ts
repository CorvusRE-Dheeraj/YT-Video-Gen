import { budgetSchema, pricingSchema, workflowDefinitionSchema, workflowExportSchema } from '@studio/shared';
import { z } from 'zod';

/**
 * OpenAPI 3.1 description served at /api/docs (Swagger UI) and /api/openapi.json.
 * Request body schemas are generated from the same Zod schemas the routes use.
 */

type Route = [
  method: string,
  path: string,
  tag: string,
  summary: string,
  body?: z.ZodTypeAny,
  auth?: 'none' | 'viewer' | 'editor' | 'admin',
];

const schema = (s: z.ZodTypeAny) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });

const ROUTES: Route[] = [
  [
    'post',
    '/auth/register',
    'Auth',
    'Create the first admin (bootstrap) or a user when registration is enabled',
    z.object({ name: z.string(), email: z.string(), password: z.string() }),
    'none',
  ],
  ['post', '/auth/login', 'Auth', 'Log in (sets HTTP-only session cookie)', z.object({ email: z.string(), password: z.string() }), 'none'],
  ['post', '/auth/logout', 'Auth', 'Log out and revoke the session', undefined, 'viewer'],
  ['get', '/auth/me', 'Auth', 'Current user', undefined, 'viewer'],
  ['get', '/workflows', 'Workflows', 'List workflows (page, pageSize, search, status)'],
  [
    'post',
    '/workflows',
    'Workflows',
    'Create a workflow (blank or video-youtube template)',
    z.object({ name: z.string(), description: z.string().optional(), template: z.enum(['blank', 'video-youtube']).optional() }),
    'editor',
  ],
  ['get', '/workflows/{id}', 'Workflows', 'Get workflow with definition, schedule and upcoming runs'],
  [
    'put',
    '/workflows/{id}',
    'Workflows',
    'Update name/description/definition',
    z.object({ name: z.string().optional(), description: z.string().optional(), definition: workflowDefinitionSchema.optional() }),
    'editor',
  ],
  ['delete', '/workflows/{id}', 'Workflows', 'Archive a workflow (history is kept)', undefined, 'editor'],
  ['post', '/workflows/{id}/activate', 'Workflows', 'Validate, snapshot and activate (registers schedule)', undefined, 'editor'],
  ['post', '/workflows/{id}/deactivate', 'Workflows', 'Deactivate (removes schedule)', undefined, 'editor'],
  [
    'post',
    '/workflows/{id}/execute',
    'Workflows',
    'Run now (manual trigger)',
    z.object({ variables: z.record(z.string(), z.string()).optional(), requestId: z.string().uuid().optional() }),
    'editor',
  ],
  ['post', '/workflows/{id}/validate', 'Workflows', 'Validate saved or supplied definition', undefined, 'editor'],
  ['post', '/workflows/{id}/duplicate', 'Workflows', 'Duplicate', undefined, 'editor'],
  ['get', '/workflows/{id}/export', 'Workflows', 'Export (no credentials or secrets)'],
  ['post', '/workflows/import', 'Workflows', 'Import an exported workflow', workflowExportSchema, 'editor'],
  ['get', '/workflows/{id}/versions', 'Workflows', 'Immutable version history'],
  ['get', '/executions', 'Executions', 'List executions (workflowId, status, triggerType, from, to, page, sort)'],
  ['get', '/executions/{id}', 'Executions', 'Execution detail with nodes, video, uploads and usage'],
  ['get', '/executions/{id}/logs', 'Executions', 'Execution logs'],
  ['get', '/executions/{id}/nodes', 'Executions', 'Node executions with inputs/outputs'],
  ['post', '/executions/{id}/retry', 'Executions', 'Retry from checkpoints (never re-uploads a completed upload)', undefined, 'editor'],
  ['post', '/executions/{id}/cancel', 'Executions', 'Cooperative cancellation', undefined, 'editor'],
  ['get', '/executions/{id}/events', 'Executions', 'Server-Sent Events stream for one execution'],
  ['get', '/prompts', 'Prompts', 'List prompt templates'],
  ['post', '/prompts', 'Prompts', 'Create prompt template with topics', undefined, 'editor'],
  ['get', '/prompts/{id}', 'Prompts', 'Get template, topics and version history'],
  ['put', '/prompts/{id}', 'Prompts', 'Update template (creates a new version when content changes)', undefined, 'editor'],
  ['delete', '/prompts/{id}', 'Prompts', 'Delete template', undefined, 'editor'],
  ['post', '/prompts/{id}/duplicate', 'Prompts', 'Duplicate template', undefined, 'editor'],
  ['post', '/prompts/{id}/preview', 'Prompts', 'Resolve variables and show next topic (does not consume a topic)', undefined, 'editor'],
  ['get', '/credentials', 'Credentials', 'List credentials (masked, never secrets)'],
  [
    'post',
    '/credentials',
    'Credentials',
    'Create credential (encrypted with AES-256-GCM)',
    z.object({
      name: z.string(),
      provider: z.enum(['gemini', 'google_tts', 'pexels', 'pixabay', 's3', 'http_header']),
      data: z.record(z.string(), z.string()),
    }),
    'editor',
  ],
  ['put', '/credentials/{id}', 'Credentials', 'Rename / rotate secret (blank fields keep stored value)', undefined, 'editor'],
  ['delete', '/credentials/{id}', 'Credentials', 'Delete credential', undefined, 'editor'],
  ['post', '/credentials/{id}/test', 'Credentials', 'Test with a free metadata request', undefined, 'editor'],
  ['get', '/integrations', 'Integrations', 'Provider cards with connection status'],
  ['post', '/integrations/gemini/test', 'Integrations', 'Test a Gemini key or saved credential', undefined, 'editor'],
  [
    'post',
    '/integrations/gemini/models',
    'Integrations',
    'Gemini models available to a saved key (cached 24 h; refresh=true calls models.list)',
    undefined,
    'editor',
  ],
  ['get', '/integrations/youtube/connect', 'Integrations', 'Start Google OAuth (PKCE); returns consent URL', undefined, 'editor'],
  ['get', '/integrations/youtube/callback', 'Integrations', 'OAuth redirect target (validates single-use state)', undefined, 'none'],
  ['get', '/integrations/youtube/channels', 'Integrations', 'Channels for a YouTube credential'],
  ['post', '/integrations/youtube/disconnect', 'Integrations', 'Revoke and delete a YouTube credential', undefined, 'editor'],
  ['get', '/integrations/piper/status', 'Integrations', 'Piper TTS (local) installation status, version, voices and last test'],
  ['get', '/integrations/piper/voices', 'Integrations', 'Installed Piper voices and the reviewed voice catalogue (licences)'],
  [
    'post',
    '/integrations/piper/test',
    'Integrations',
    'Piper installation check, or a real local test synthesis validated with FFprobe',
    z.object({ mode: z.enum(['installation', 'voice']), voiceId: z.string().optional() }),
    'editor',
  ],
  [
    'post',
    '/integrations/piper/preview',
    'Integrations',
    'Generate a short local voice preview (max 600 characters, 10 per minute per user)',
    z.object({
      voiceId: z.string().optional(),
      text: z.string().max(600).optional(),
      speakingRate: z.number().min(0.5).max(2).optional(),
      sentenceSilence: z.number().min(0).max(2).optional(),
      voiceVolume: z.number().min(0.1).max(3).optional(),
    }),
    'editor',
  ],
  ['get', '/integrations/piper/preview/{id}', 'Integrations', 'Preview WAV (owner only, expires after 15 minutes; ?download=1)'],
  [
    'post',
    '/integrations/piper/voices/install',
    'Integrations',
    'Install a voice from huggingface.co/rhasspy/piper-voices (size + MD5 verified)',
    z.object({ voiceId: z.string() }),
    'admin',
  ],
  ['delete', '/integrations/piper/voices/{id}', 'Integrations', 'Remove an installed Piper voice (not the default)', undefined, 'admin'],
  ['get', '/videos', 'Videos', 'Media library (status, published, workflowId, search)'],
  ['get', '/videos/{id}', 'Videos', 'Video detail with uploads and approval'],
  ['patch', '/videos/{id}', 'Videos', 'Edit title/description/tags before publishing', undefined, 'editor'],
  ['get', '/videos/{id}/preview', 'Videos', 'Authenticated range-streamed MP4'],
  ['get', '/videos/{id}/download', 'Videos', 'Download MP4'],
  ['get', '/videos/{id}/thumbnail', 'Videos', 'Thumbnail JPEG'],
  ['get', '/videos/{id}/subtitles', 'Videos', 'SRT or VTT captions (?format=srt|vtt)'],
  ['post', '/videos/{id}/approve', 'Videos', 'Approve (optionally edit title/description) and resume the workflow', undefined, 'editor'],
  ['post', '/videos/{id}/reject', 'Videos', 'Reject publishing', undefined, 'editor'],
  ['post', '/videos/{id}/regenerate', 'Videos', 'Reject and regenerate from the AI step', undefined, 'editor'],
  ['post', '/videos/{id}/publish', 'Videos', 'Publish manually (queued upload)', undefined, 'editor'],
  [
    'post',
    '/videos/{id}/reset-upload',
    'Videos',
    'Reset an UNCERTAIN/FAILED upload after manual verification',
    z.object({ confirm: z.literal(true) }),
    'editor',
  ],
  ['get', '/media', 'Media', 'Uploaded music/images'],
  ['post', '/media', 'Media', 'Upload music or image (multipart: file, license, attribution)', undefined, 'editor'],
  ['get', '/media-library', 'Media library', 'Local Stock Media Library items and summary (?q, ?category, ?kind=video|image)'],
  ['get', '/media-library/summary', 'Media library', 'Counts by kind, orientation and category (used by validation)'],
  [
    'post',
    '/media-library',
    'Media library',
    'Upload a licensed MP4 or image (multipart: file, license, title, description, category, tags, attribution, sourceUrl)',
    undefined,
    'editor',
  ],
  ['patch', '/media-library/{id}', 'Media library', 'Edit title, description, category, tags, licence or source', undefined, 'editor'],
  ['get', '/media-library/{id}/file', 'Media library', 'Stream the file (Range supported)'],
  ['delete', '/media-library/{id}', 'Media library', 'Remove an item (rendered videos keep their own copies)', undefined, 'editor'],
  ['get', '/dashboard/summary', 'Dashboard', 'KPIs, trends, recent activity (demo data flagged)'],
  ['get', '/analytics/executions', 'Analytics', '30-day execution trend'],
  ['get', '/analytics/costs', 'Analytics', 'Estimated cost by day, month, provider and execution'],
  ['get', '/analytics/videos', 'Analytics', 'Video and publication statistics'],
  ['get', '/events', 'Dashboard', 'Global Server-Sent Events stream'],
  ['get', '/system/health', 'System', 'Health of database, Redis, workers, FFmpeg and storage', undefined, 'none'],
  ['get', '/settings', 'Settings', 'Mode, pricing, budget and brand settings'],
  [
    'put',
    '/settings/mode',
    'Settings',
    'Switch demo/real mode',
    z.object({ demoMode: z.boolean(), demoFailureRate: z.number().optional() }),
    'admin',
  ],
  ['put', '/settings/pricing', 'Settings', 'Set estimated pricing values', pricingSchema, 'admin'],
  ['put', '/settings/budget', 'Settings', 'Set budgets and limits', budgetSchema, 'admin'],
  ['put', '/settings/brand', 'Settings', 'Brand settings used by prompts', undefined, 'editor'],
  ['get', '/users', 'Users', 'List users', undefined, 'admin'],
  ['post', '/users', 'Users', 'Create user', undefined, 'admin'],
  ['get', '/notifications', 'Notifications', 'Recent notifications'],
  ['get', '/audit-logs', 'Audit', 'Audit trail', undefined, 'admin'],
  ['get', '/search', 'Search', 'Global search'],
  ['post', '/webhooks/{workflowId}/{nodeId}', 'Webhooks', 'Trigger an active workflow (header X-Studio-Webhook-Token)', undefined, 'none'],
];

export function buildOpenApi(serverUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [method, path, tag, summary, body, auth = 'viewer'] of ROUTES) {
    const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    paths[path] ??= {};
    paths[path][method] = {
      tags: [tag],
      summary,
      description:
        auth === 'none'
          ? 'No session required.'
          : `Requires role: ${auth.toUpperCase()} or higher. State-changing requests must send header X-Studio-CSRF: 1.`,
      ...(params.length ? { parameters: params } : {}),
      ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: schema(body) } } } } : {}),
      responses: {
        '200': { description: 'OK' },
        '400': { $ref: '#/components/responses/Error' },
        '401': { $ref: '#/components/responses/Error' },
        '403': { $ref: '#/components/responses/Error' },
        '404': { $ref: '#/components/responses/Error' },
      },
      ...(auth === 'none' ? { security: [] } : {}),
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'AI Workflow Automation Studio API',
      version: '0.1.0',
      description:
        'REST API for the visual workflow builder, execution engine and media library. Authentication uses an HTTP-only session cookie.',
    },
    servers: [{ url: `${serverUrl}/api` }],
    security: [{ cookieAuth: [] }],
    components: {
      securitySchemes: { cookieAuth: { type: 'apiKey', in: 'cookie', name: 'studio_session' } },
      responses: {
        Error: {
          description: 'Error',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  error: {
                    type: 'object',
                    properties: { code: { type: 'string' }, message: { type: 'string' }, details: {}, requestId: { type: 'string' } },
                    required: ['code', 'message'],
                  },
                },
              },
            },
          },
        },
      },
    },
    paths,
  };
}
