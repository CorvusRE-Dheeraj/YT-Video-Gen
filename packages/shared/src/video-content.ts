import { z } from 'zod';

/**
 * Structured content produced by the Gemini node. The model output is treated as
 * untrusted data: it is validated with this schema and is never executed or used
 * to change credentials, permissions or publishing settings.
 */

export const TRANSITIONS = ['cut', 'fade', 'dissolve', 'slide'] as const;

export const sceneSchema = z.object({
  sceneId: z.coerce.number().int().min(1).max(200),
  durationSeconds: z.number().min(1).max(60),
  narration: z.string().min(1).max(1500),
  visualPrompt: z.string().min(1).max(1500),
  subtitleText: z.string().min(1).max(1500),
  transition: z.enum(TRANSITIONS).catch('cut'),
  /**
   * Optional short stock-footage search terms written by the model (e.g. ["ocean waves", "beach"]).
   * Used by stock providers (Wikimedia Commons) before falling back to words from `visualPrompt`.
   * Lenient: malformed values are dropped rather than failing the whole script.
   */
  searchKeywords: z.array(z.string().trim().min(1).max(60)).max(8).optional().catch(undefined),
});
export type Scene = z.infer<typeof sceneSchema>;

export const videoContentSchema = z
  .object({
    title: z.string().min(3).max(100),
    description: z.string().min(1).max(4900),
    language: z.string().min(2).max(35),
    durationSeconds: z.number().min(5).max(3600),
    aspectRatio: z.enum(['16:9', '9:16', '1:1']),
    script: z.string().min(1).max(20000),
    scenes: z.array(sceneSchema).min(1).max(120),
    tags: z.array(z.string().min(1).max(100)).max(50),
    hashtags: z.array(z.string().min(1).max(100)).max(30),
    thumbnailPrompt: z.string().min(1).max(1500),
    callToAction: z.string().max(500),
  })
  .superRefine((value, ctx) => {
    // YouTube rejects titles/descriptions containing angle brackets.
    if (/[<>]/.test(value.title)) {
      ctx.addIssue({ code: 'custom', path: ['title'], message: 'Title must not contain < or >' });
    }
    if (/[<>]/.test(value.description)) {
      ctx.addIssue({
        code: 'custom',
        path: ['description'],
        message: 'Description must not contain < or >',
      });
    }
    // YouTube limits the combined tag length to 500 characters.
    const tagChars = value.tags.reduce((n, t) => n + t.length + (t.includes(' ') ? 2 : 0), 0);
    if (tagChars > 500) {
      ctx.addIssue({ code: 'custom', path: ['tags'], message: 'Combined tag length exceeds 500 characters' });
    }
    const ids = new Set<number>();
    for (const scene of value.scenes) {
      if (ids.has(scene.sceneId)) {
        ctx.addIssue({ code: 'custom', path: ['scenes'], message: `Duplicate sceneId ${scene.sceneId}` });
      }
      ids.add(scene.sceneId);
    }
  });
export type VideoContent = z.infer<typeof videoContentSchema>;

/**
 * JSON Schema handed to Gemini's structured output feature. Kept hand-written
 * (instead of generated) so it only uses the subset of JSON Schema that the
 * Gemini API documents as supported.
 */
export const videoContentJsonSchema = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'YouTube title, max 100 characters, no < or >' },
    description: { type: 'string', description: 'YouTube description including hashtags' },
    language: { type: 'string', description: 'BCP-47 language code, e.g. en-US' },
    durationSeconds: { type: 'number', description: 'Total target duration in seconds' },
    aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'] },
    script: { type: 'string', description: 'Full narration script' },
    scenes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sceneId: { type: 'integer' },
          durationSeconds: { type: 'number' },
          narration: { type: 'string' },
          visualPrompt: { type: 'string', description: 'Prompt describing visuals for this scene' },
          subtitleText: { type: 'string' },
          transition: { type: 'string', enum: [...TRANSITIONS] },
          searchKeywords: {
            type: 'array',
            items: { type: 'string' },
            description:
              '2-3 plain search phrases of 1-3 common nouns each for this scene, most visual first (e.g. "ocean waves", "beach"); no adjectives like cinematic, 4K or footage',
          },
        },
        required: ['sceneId', 'durationSeconds', 'narration', 'visualPrompt', 'subtitleText', 'transition'],
      },
    },
    tags: { type: 'array', items: { type: 'string' } },
    hashtags: { type: 'array', items: { type: 'string' } },
    thumbnailPrompt: { type: 'string' },
    callToAction: { type: 'string' },
  },
  required: [
    'title',
    'description',
    'language',
    'durationSeconds',
    'aspectRatio',
    'script',
    'scenes',
    'tags',
    'hashtags',
    'thumbnailPrompt',
    'callToAction',
  ],
} as const;

/** Parse raw model text (which may be wrapped in a markdown fence) into validated content. */
export function parseVideoContent(raw: string): { success: true; data: VideoContent } | { success: false; error: string } {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence?.[1]) text = fence[1];
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { success: false, error: 'Model response is not valid JSON' };
  }
  const result = videoContentSchema.safeParse(json);
  if (!result.success) {
    const details = result.error.issues
      .slice(0, 8)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return { success: false, error: `Model response failed schema validation: ${details}` };
  }
  return { success: true, data: result.data };
}
