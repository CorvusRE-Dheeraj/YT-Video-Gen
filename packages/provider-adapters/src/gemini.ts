import { GoogleGenAI } from '@google/genai';
import { StudioError, type VideoContent, parseVideoContent, videoContentJsonSchema } from '@studio/shared';
import { fromSdkError } from './http.js';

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
      throw fromSdkError(err, 'Gemini');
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
      throw fromSdkError(err, 'Gemini');
    }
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
