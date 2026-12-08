import type { PrismaClient } from '@prisma/client';
import { json } from '../lib/prisma.js';
import { defaultVideoWorkflow } from './workflow-templates.js';

/**
 * Example prompt templates and a demo workflow. Created for the first
 * administrator on registration and by `npm run db:seed`. Idempotent: existing
 * templates (matched by name) and workflows are left untouched.
 */

export interface ExampleTemplate {
  name: string;
  category: string;
  description: string;
  content: string;
  variables: Record<string, string>;
  topics: string[];
}

export const EXAMPLE_TEMPLATES: ExampleTemplate[] = [
  {
    name: 'AI Education Shorts',
    category: 'education',
    description: 'Short explainers that make an AI concept understandable in under a minute.',
    content:
      'Create a {{video_duration}}-second educational video that explains "{{topic}}" to {{target_audience}}. ' +
      'Start with a surprising hook, explain the idea with one everyday analogy and one concrete example, ' +
      'avoid jargon, and close with: {{call_to_action}}',
    variables: {
      target_audience: 'beginners curious about AI',
      tone: 'friendly and clear',
      call_to_action: 'Follow for a new AI concept every day.',
    },
    topics: [
      'What is a large language model?',
      'How image generators turn text into pictures',
      'What AI "hallucinations" are and how to spot them',
      'Machine learning vs. traditional programming',
      'What a neural network actually computes',
    ],
  },
  {
    name: 'Technology News Brief',
    category: 'news',
    description: 'A neutral, factual summary of a technology trend. Gemini is instructed not to invent facts.',
    content:
      'Create a {{video_duration}}-second technology briefing for {{date}} about "{{topic}}". ' +
      'Summarise why it matters, who it affects and what to watch next. Stay factual and neutral; ' +
      'do not invent statistics, quotes or release dates. Audience: {{target_audience}}.',
    variables: { target_audience: 'tech-savvy professionals', tone: 'concise and neutral' },
    topics: [
      'The shift to on-device AI',
      'Why chip supply chains matter for consumers',
      'Passkeys replacing passwords',
      'The growth of open-source AI models',
    ],
  },
  {
    name: 'Product Marketing Spot',
    category: 'marketing',
    description: 'A benefit-led promotional video for a product or feature of your brand.',
    content:
      'Create a {{video_duration}}-second promotional video for {{brand_name}} about "{{topic}}". ' +
      'Lead with the customer problem, show how the feature solves it in three short scenes, ' +
      'avoid unverifiable claims, and finish with: {{call_to_action}}',
    variables: {
      brand_name: 'Your Brand',
      target_audience: 'small business owners',
      tone: 'energetic and confident',
      call_to_action: 'Visit our website to try it free.',
    },
    topics: ['Automating weekly reports', 'One dashboard for every team', 'Saving time with templates'],
  },
  {
    name: 'Business Education',
    category: 'education',
    description: 'Practical business concepts explained with simple examples.',
    content:
      'Create a {{video_duration}}-second lesson on "{{topic}}" for {{target_audience}}. ' +
      'Define the concept in one sentence, walk through a simple numeric example, list one common mistake, ' +
      'and end with: {{call_to_action}}',
    variables: {
      target_audience: 'first-time founders',
      tone: 'practical and encouraging',
      call_to_action: 'Subscribe for weekly business basics.',
    },
    topics: [
      'Cash flow vs. profit',
      'How to calculate customer acquisition cost',
      'What a unit economics model shows',
      'Pricing by value instead of cost',
    ],
  },
  {
    name: 'Property Technology Explainer',
    category: 'proptech',
    description: 'How technology is changing how property is bought, sold and managed.',
    content:
      'Create a {{video_duration}}-second explainer about "{{topic}}" in property technology for {{target_audience}}. ' +
      'Describe the old way, the new tech-enabled way, one benefit and one limitation. Avoid legal or financial advice.',
    variables: { target_audience: 'property managers and agents', tone: 'informative' },
    topics: ['Virtual property tours', 'Smart building sensors', 'Digital tenant screening', 'Online rent collection'],
  },
  {
    name: 'Real Estate Education',
    category: 'real-estate',
    description: 'Neutral real estate fundamentals for first-time buyers. Not financial advice.',
    content:
      'Create a {{video_duration}}-second beginner video explaining "{{topic}}" for {{target_audience}}. ' +
      'Use plain language, one worked example with round numbers, and state clearly that this is general education, ' +
      'not financial or legal advice. End with: {{call_to_action}}',
    variables: {
      target_audience: 'first-time home buyers',
      tone: 'calm and reassuring',
      call_to_action: 'Follow for more home-buying basics.',
    },
    topics: ['What a down payment is', 'Fixed vs. variable rate mortgages', 'What a home inspection checks', 'Closing costs explained'],
  },
  {
    name: 'Daily Motivation',
    category: 'motivation',
    description: 'Short motivational videos built around one actionable idea.',
    content:
      'Create a {{video_duration}}-second motivational video about "{{topic}}". ' +
      'Use one short relatable story, one actionable step viewers can take today, and an uplifting final line. ' +
      'Do not attribute quotes to real people.',
    variables: { target_audience: 'young professionals', tone: 'warm and uplifting' },
    topics: [
      'Starting before you feel ready',
      'The power of small daily habits',
      'Learning from failure',
      'Focusing on one thing at a time',
    ],
  },
];

export const DEMO_WORKFLOW_NAME = 'Demo: AI Video to YouTube (every 6 hours)';

export async function seedExampleContent(
  prisma: PrismaClient,
  ownerId: string,
  opts: { timezone?: string } = {},
): Promise<{ templates: number; workflowCreated: boolean }> {
  let created = 0;
  let firstTemplateId: string | null = null;
  for (const t of EXAMPLE_TEMPLATES) {
    let tpl = await prisma.promptTemplate.findUnique({ where: { ownerId_name: { ownerId, name: t.name } } });
    if (!tpl) {
      tpl = await prisma.promptTemplate.create({
        data: {
          ownerId,
          name: t.name,
          description: t.description,
          category: t.category,
          content: t.content,
          variables: json(t.variables),
          isExample: true,
          versions: { create: { version: 1, name: t.name, content: t.content, variables: json(t.variables) } },
          topics: { create: t.topics.map((topic, position) => ({ topic, position })) },
        },
      });
      created++;
    }
    firstTemplateId ??= tpl.id;
  }

  const existing = await prisma.workflow.findFirst({ where: { ownerId, name: DEMO_WORKFLOW_NAME } });
  if (existing) return { templates: created, workflowCreated: false };
  const def = defaultVideoWorkflow({ promptTemplateId: firstTemplateId, ...(opts.timezone ? { timezone: opts.timezone } : {}) });
  // Use the template's content and rotate its topics.
  for (const n of def.nodes) {
    if (n.type === 'input.prompt') n.data.config = { ...n.data.config, prompt: '', topic: '', topicRotation: 'sequential' };
  }
  await prisma.workflow.create({
    data: {
      ownerId,
      name: DEMO_WORKFLOW_NAME,
      description:
        'Example workflow: Schedule (every 6h) -> Prompt -> Gemini -> Video -> Voiceover -> Subtitles -> Music -> Render -> Thumbnail -> Approval -> YouTube -> Published. ' +
        'In demo mode every external call is simulated and nothing is uploaded.',
      status: 'DRAFT',
      isDemo: true,
      nodes: json(def.nodes),
      edges: json(def.edges),
      settings: json(def.settings),
    },
  });
  return { templates: created, workflowCreated: true };
}
