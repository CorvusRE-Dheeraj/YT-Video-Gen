import { GoogleGenAI } from '@google/genai';
import { StudioError, type VideoContent, parseVideoContent, redactString, toStudioError, videoContentJsonSchema } from '@studio/shared';

/** A Gemini model the API key can call with generateContent (from models.list). */
export interface GeminiModelInfo {
  /** Model id without the "models/" prefix, e.g. "gemini-3.8-flash". */
  id: string;
  displayName: string;
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
}

/** Parse a google.rpc.RetryInfo duration such as "35s" or "1.5s" into milliseconds. */
export function parseGeminiRetryDelay(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const m = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  return m ? Math.round(Number(m[1]) * 1000) : undefined;
}

interface GeminiErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: { '@type'?: string; retryDelay?: string; violations?: { quotaId?: string; quotaMetric?: string }[] }[];
  };
}

/**
 * Map an @google/genai error to a StudioError with a readable message (the SDK puts the whole JSON
 * error body into `message`). Verified against @google/genai 3.7.0 (ApiError {status, message}) and the
 * Gemini troubleshooting/rate-limit docs on 2026-12-16:
 * - 503 UNAVAILABLE ("high demand"), 500 INTERNAL, 502 → `provider` (transient), code GEMINI_UNAVAILABLE etc.
 * - 504 DEADLINE_EXCEEDED / 408 → `timeout`; network failures → `network`.
 * - 429 RESOURCE_EXHAUSTED → `rate_limit`, except a per-day quota (QuotaFailure quotaId "...PerDay...") → `quota`.
 *   RetryInfo.retryDelay becomes retryAfterMs (the API's Retry-After).
 * - 404 → `not_found` (model not available to this key), 401/403 → auth/permission, 400 API key invalid → auth.
 */
export function classifyGeminiError(err: unknown, model: string): StudioError {
  if (err instanceof StudioError) return err;
  const status = (err as { status?: unknown })?.status;
  const raw = err instanceof Error ? err.message : String(err);
  if (typeof status !== 'number') {
    const e = toStudioError(err);
    const kind = e.kind === 'internal' && /fetch failed|network|socket|ECONN/i.test(raw) ? 'network' : e.kind;
    return new StudioError(kind, `Gemini (${model}): ${redactString(e.message)}`, {
      cause: err,
      code: kind === 'network' ? 'GEMINI_NETWORK' : e.code,
    });
  }
  let body: GeminiErrorBody | undefined;
  try {
    body = JSON.parse(raw) as GeminiErrorBody;
  } catch {
    body = undefined;
  }
  const apiStatus = body?.error?.status ?? '';
  const apiMessage = body?.error?.message ?? raw;
  const details = body?.error?.details ?? [];
  const retryAfterMs = details.map((d) => parseGeminiRetryDelay(d.retryDelay)).find((v) => v !== undefined);
  const quotaIds = details.flatMap((d) => d.violations ?? []).map((v) => `${v.quotaId ?? ''} ${v.quotaMetric ?? ''}`);
  const message = `Gemini (${model}): HTTP ${status}${apiStatus ? ` ${apiStatus}` : ''} — ${redactString(apiMessage).slice(0, 400)}`;
  const base = { httpStatus: status, cause: err, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 429) {
    const daily = quotaIds.some((q) => /PerDay/i.test(q)) || /per day|daily/i.test(apiMessage);
    return daily
      ? new StudioError('quota', message, { ...base, code: 'GEMINI_DAILY_QUOTA' })
      : new StudioError('rate_limit', message, { ...base, code: 'GEMINI_RATE_LIMITED' });
  }
  if (status === 503) return new StudioError('provider', message, { ...base, code: 'GEMINI_UNAVAILABLE' });
  if (status === 500 || status === 502) return new StudioError('provider', message, { ...base, code: 'GEMINI_SERVER_ERROR' });
  if (status === 504 || status === 408) return new StudioError('timeout', message, { ...base, code: 'GEMINI_TIMEOUT' });
  if (status === 404) return new StudioError('not_found', message, { ...base, code: 'GEMINI_MODEL_NOT_FOUND' });
  if (status === 401) return new StudioError('auth', message, { ...base, code: 'GEMINI_AUTH' });
  if (status === 403) return new StudioError('permission', message, { ...base, code: 'GEMINI_PERMISSION' });
  if (status === 400 && /api key not valid|API_KEY_INVALID/i.test(raw))
    return new StudioError('auth', message, { ...base, code: 'GEMINI_AUTH' });
  if (status >= 500) return new StudioError('provider', message, { ...base, code: 'GEMINI_SERVER_ERROR' });
  return new StudioError('validation', message, { ...base, code: 'GEMINI_BAD_REQUEST' });
}

export interface ContentRequest {
  model: string;
  systemInstruction: string;
  prompt: string;
  temperature: number;
  maxOutputTokens: number;
  timeoutMs: number;
  /** Values used by the demo generator to produce coherent output. */
  brief: {
    topic: string;
    language: string;
    durationSeconds: number;
    aspectRatio: '16:9' | '9:16' | '1:1';
    brandName: string;
    callToAction: string;
    targetAudience: string;
  };
  signal?: AbortSignal;
}

export interface ContentResult {
  content: VideoContent;
  model: string;
  inputTokens: number;
  outputTokens: number;
  simulated: boolean;
}

export interface ContentProvider {
  generate(req: ContentRequest): Promise<ContentResult>;
}

/**
 * Real Gemini provider using the official @google/genai SDK with structured
 * JSON output (responseMimeType + responseJsonSchema). The response is still
 * validated with Zod because model output is untrusted.
 */
export class GeminiContentProvider implements ContentProvider {
  private readonly client: GoogleGenAI;

  constructor(apiKey: string) {
    if (!apiKey) throw new StudioError('auth', 'Gemini: API key is missing');
    this.client = new GoogleGenAI({ apiKey });
  }

  async generate(req: ContentRequest): Promise<ContentResult> {
    let response;
    try {
      response = await this.client.models.generateContent({
        model: req.model,
        contents: req.prompt,
        config: {
          systemInstruction: req.systemInstruction,
          temperature: req.temperature,
          maxOutputTokens: req.maxOutputTokens,
          responseMimeType: 'application/json',
          responseJsonSchema: videoContentJsonSchema,
          abortSignal: req.signal ?? AbortSignal.timeout(req.timeoutMs),
          httpOptions: { timeout: req.timeoutMs },
        },
      });
    } catch (err) {
      if (req.signal?.aborted) throw new StudioError('cancelled', 'Gemini: request cancelled', { cause: err });
      throw classifyGeminiError(err, req.model);
    }
    const usage = response.usageMetadata;
    const inputTokens = usage?.promptTokenCount ?? 0;
    const outputTokens = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
    const finish = response.candidates?.[0]?.finishReason;
    const text = response.text;
    if (!text) {
      const blocked = response.promptFeedback?.blockReason;
      throw new StudioError(
        'validation',
        blocked ? `Gemini blocked the prompt (${blocked})` : `Gemini returned no text (finish reason: ${finish ?? 'unknown'})`,
        { details: { inputTokens, outputTokens } },
      );
    }
    const parsed = parseVideoContent(text);
    if (!parsed.success) {
      const hint = finish === 'MAX_TOKENS' ? ' — output was truncated; increase the output token limit' : '';
      throw new StudioError('validation', `Gemini: ${parsed.error}${hint}`, { details: { inputTokens, outputTokens } });
    }
    return { content: parsed.data, model: req.model, inputTokens, outputTokens, simulated: false };
  }

  /** Cheap connectivity/credential test: fetch model metadata (no tokens consumed). */
  async test(model: string): Promise<string> {
    try {
      const m = await this.client.models.get({ model });
      return `Connected. Model ${m.displayName ?? m.name ?? model} is available.`;
    } catch (err) {
      throw classifyGeminiError(err, model);
    }
  }

  /**
   * Models this API key can use for text generation (models.list, no tokens consumed). Verified against
   * @google/genai 3.7.0 on 2026-12-16: `models.list({config})` returns an async-iterable Pager of Model with
   * `name` ("models/…"), `displayName`, token limits and `supportedActions` (from supportedGenerationMethods).
   */
  async listModels(signal?: AbortSignal): Promise<GeminiModelInfo[]> {
    const out: GeminiModelInfo[] = [];
    try {
      const pager = await this.client.models.list({ config: { pageSize: 100, ...(signal ? { abortSignal: signal } : {}) } });
      for await (const m of pager) {
        const id = (m.name ?? '').replace(/^models\//, '');
        if (!id || !(m.supportedActions ?? []).includes('generateContent')) continue;
        out.push({
          id,
          displayName: m.displayName ?? id,
          inputTokenLimit: m.inputTokenLimit ?? null,
          outputTokenLimit: m.outputTokenLimit ?? null,
        });
        if (out.length >= 500) break;
      }
    } catch (err) {
      throw classifyGeminiError(err, 'models.list');
    }
    return out;
  }
}

/**
 * Demo provider: deterministic, offline content built from the brief. Clearly
 * marked `simulated: true`; never used when real mode is enabled.
 */
export class DemoContentProvider implements ContentProvider {
  constructor(private readonly opts: { failRate?: number; latencyMs?: number } = {}) {}

  async generate(req: ContentRequest): Promise<ContentResult> {
    await new Promise((r) => setTimeout(r, this.opts.latencyMs ?? 600));
    if (this.opts.failRate && Math.random() < this.opts.failRate) {
      throw new StudioError('rate_limit', 'Demo Gemini: simulated 429 rate limit', { retryAfterMs: 1500 });
    }
    const b = req.brief;
    const topic = b.topic || 'Getting started with workflow automation';
    const sceneCount = Math.max(3, Math.min(8, Math.round(b.durationSeconds / 10)));
    const per = Math.round((b.durationSeconds / sceneCount) * 10) / 10;
    const beats = [
      `Here is why ${topic} matters right now.`,
      `First, the core idea behind ${topic}, explained simply.`,
      `A practical example you can try today.`,
      `The most common mistake people make, and how to avoid it.`,
      `A quick tip that saves real time.`,
      `What experts watch for next.`,
      `How this applies to ${b.targetAudience || 'your work'}.`,
      `Let's recap the key points.`,
    ];
    const scenes = Array.from({ length: sceneCount }, (_, i) => {
      const narration = i === sceneCount - 1 && b.callToAction ? `${beats[i % beats.length]} ${b.callToAction}` : beats[i % beats.length]!;
      return {
        sceneId: i + 1,
        durationSeconds: per,
        narration,
        visualPrompt: `Clean motion graphic illustrating: ${narration}`,
        subtitleText: narration,
        transition: (i % 2 === 0 ? 'fade' : 'cut') as 'fade' | 'cut',
      };
    });
    const title = `${topic}`.slice(0, 90);
    const hashtags = ['#demo', `#${topic.replace(/[^A-Za-z0-9]/g, '').slice(0, 30) || 'automation'}`];
    const content: VideoContent = {
      title: `[DEMO] ${title}`.slice(0, 100),
      description: `DEMO CONTENT generated offline (no AI call).\n\nA short video about ${topic}${b.brandName ? ` by ${b.brandName}` : ''}.\n\n${b.callToAction}\n\n${hashtags.join(' ')}`,
      language: b.language,
      durationSeconds: Math.round(per * sceneCount),
      aspectRatio: b.aspectRatio,
      script: scenes.map((s) => s.narration).join(' '),
      scenes,
      tags: [
        'demo',
        ...topic
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length > 3)
          .slice(0, 6),
      ],
      hashtags,
      thumbnailPrompt: `Bold title card for "${title}"`,
      callToAction: b.callToAction || 'Subscribe for more.',
    };
    const inputTokens = Math.ceil((req.systemInstruction.length + req.prompt.length) / 4);
    const outputTokens = Math.ceil(JSON.stringify(content).length / 4);
    return { content, model: `${req.model} (simulated)`, inputTokens, outputTokens, simulated: true };
  }
}
