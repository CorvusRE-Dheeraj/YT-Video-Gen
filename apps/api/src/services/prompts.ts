import type { PromptTemplate, Topic } from '@prisma/client';
import { StudioError, extractVariables, resolveTemplate } from '@studio/shared';
import type { AppContext } from '../context.js';

/**
 * Prompt resolution: picks the next topic, merges variables from (lowest to
 * highest priority) template defaults → brand settings → node config → run input,
 * and fails fast on unresolved variables.
 */

export interface PromptBriefConfig {
  promptTemplateId: string | null;
  topic: string;
  prompt: string;
  targetAudience: string;
  language: string;
  tone: string;
  durationSeconds: number;
  videoFormat: '16:9' | '9:16' | '1:1';
  brandName: string;
  callToAction: string;
  additionalInstructions: string;
  topicRotation: 'none' | 'sequential' | 'random';
  useBrandSettings: boolean;
}

export interface ResolvedPrompt {
  text: string;
  topic: string;
  topicId: string | null;
  templateId: string | null;
  variables: Record<string, string>;
  language: string;
  durationSeconds: number;
  aspectRatio: '16:9' | '9:16' | '1:1';
  brandName: string;
  callToAction: string;
  targetAudience: string;
  tone: string;
}

/** Choose a topic without consuming it (preview) — consumption happens via markTopicUsed. */
export function chooseTopic(topics: Topic[], mode: 'sequential' | 'random', random: () => number = Math.random): Topic | null {
  const active = topics.filter((t) => t.status === 'ACTIVE');
  if (!active.length) return null;
  // Least recently used first; never-used topics first in list order.
  const sorted = [...active].sort((a, b) => {
    const at = a.lastUsedAt?.getTime() ?? -1;
    const bt = b.lastUsedAt?.getTime() ?? -1;
    return at - bt || a.position - b.position;
  });
  if (mode === 'sequential') return sorted[0]!;
  // Random among the least recently used half to avoid repeats.
  const pool = sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 2)));
  return pool[Math.floor(random() * pool.length)]!;
}

export async function markTopicUsed(ctx: AppContext, topicId: string): Promise<void> {
  await ctx.prisma.topic.update({ where: { id: topicId }, data: { lastUsedAt: new Date(), usageCount: { increment: 1 } } });
}

export function formatDate(timezone: string, d = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export async function resolvePrompt(
  ctx: AppContext,
  ownerId: string,
  cfg: PromptBriefConfig,
  opts: { timezone: string; runVariables?: Record<string, string>; maxDurationSeconds?: number },
): Promise<ResolvedPrompt> {
  let template: (PromptTemplate & { topics: Topic[] }) | null = null;
  if (cfg.promptTemplateId) {
    template = await ctx.prisma.promptTemplate.findFirst({ where: { id: cfg.promptTemplateId, ownerId }, include: { topics: true } });
    if (!template) throw new StudioError('validation', 'Selected prompt template no longer exists');
  }
  const brand = cfg.useBrandSettings ? await ctx.prisma.brandSettings.findUnique({ where: { ownerId } }) : null;
  const tplVars = (template?.variables as Record<string, string> | null) ?? {};

  let topic = cfg.topic.trim();
  let topicId: string | null = null;
  if (cfg.topicRotation !== 'none' && template && template.topics.length) {
    const chosen = chooseTopic(template.topics, cfg.topicRotation);
    if (chosen) {
      topic = chosen.topic;
      topicId = chosen.id;
    }
  }
  if (!topic) topic = String(opts.runVariables?.topic ?? tplVars.topic ?? '').trim();
  if (!topic) throw new StudioError('validation', 'No topic available: add topics to the template or set a topic on the Prompt Input node');

  const pick = (...vals: (string | undefined | null)[]) => vals.find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? '';
  const durationSeconds = cfg.durationSeconds;
  if (opts.maxDurationSeconds && durationSeconds > opts.maxDurationSeconds) {
    throw new StudioError(
      'validation',
      `Requested duration ${durationSeconds}s exceeds the configured maximum of ${opts.maxDurationSeconds}s`,
    );
  }

  const variables: Record<string, string> = {
    ...tplVars,
    topic,
    date: formatDate(opts.timezone),
    brand_name: pick(cfg.brandName, brand?.brandName, tplVars.brand_name),
    target_audience: pick(cfg.targetAudience, brand?.audience, tplVars.target_audience),
    video_duration: String(durationSeconds),
    language: pick(cfg.language, tplVars.language, 'en-US'),
    call_to_action: pick(cfg.callToAction, brand?.callToAction, tplVars.call_to_action),
    tone: pick(cfg.tone, brand?.tone, tplVars.tone),
    video_format: cfg.videoFormat,
    website: pick(brand?.website, tplVars.website),
    ...(opts.runVariables ?? {}),
  };
  variables.topic = topic;

  const source = pick(cfg.prompt, template?.content);
  if (!source) throw new StudioError('validation', 'Prompt is empty: write a prompt or select a template');
  const resolved = resolveTemplate(source, variables);
  if (resolved.missing.length) {
    throw new StudioError('validation', `Unknown prompt variables: ${resolved.missing.map((m) => `{{${m}}}`).join(', ')}`);
  }

  const brief = [
    resolved.text.trim(),
    '',
    'Requirements:',
    `- Topic: ${topic}`,
    `- Total duration: ${durationSeconds} seconds (scene durations must add up to this)`,
    `- Aspect ratio: ${cfg.videoFormat}`,
    `- Language: ${variables.language}`,
    variables.target_audience ? `- Target audience: ${variables.target_audience}` : '',
    variables.tone ? `- Tone: ${variables.tone}` : '',
    variables.brand_name ? `- Brand: ${variables.brand_name}` : '',
    variables.call_to_action ? `- End with this call to action: ${variables.call_to_action}` : '',
    cfg.additionalInstructions ? `- Additional instructions: ${resolveTemplate(cfg.additionalInstructions, variables).text}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    text: brief,
    topic,
    topicId,
    templateId: template?.id ?? null,
    variables,
    language: variables.language!,
    durationSeconds,
    aspectRatio: cfg.videoFormat,
    brandName: variables.brand_name ?? '',
    callToAction: variables.call_to_action ?? '',
    targetAudience: variables.target_audience ?? '',
    tone: variables.tone ?? '',
  };
}

export function templateVariables(content: string): string[] {
  return extractVariables(content);
}
