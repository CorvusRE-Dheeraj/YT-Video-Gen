import { defaultNodeConfig } from '@studio/node-registry';
import type { WorkflowDefinition } from '@studio/shared';

/**
 * The default AI-video → YouTube workflow:
 * Schedule → Prompt → Gemini → Video Generation → Voiceover → Subtitles →
 * Background Music → Rendering → Thumbnail → Approval (optional) → YouTube → Published
 */
export function defaultVideoWorkflow(opts: { promptTemplateId?: string | null; timezone?: string } = {}): WorkflowDefinition {
  const chain: { id: string; type: string; label?: string; config?: Record<string, unknown> }[] = [
    { id: 'schedule', type: 'trigger.schedule', config: { timezone: opts.timezone ?? 'UTC' } },
    {
      id: 'prompt',
      type: 'input.prompt',
      config: {
        promptTemplateId: opts.promptTemplateId ?? null,
        topic: 'How AI is changing everyday work',
        prompt:
          'Create an engaging {{video_duration}}-second educational video about "{{topic}}" for {{target_audience}}. ' +
          'Open with a hook, explain 3 key ideas with concrete examples, and end with: {{call_to_action}}',
        targetAudience: 'curious professionals',
        callToAction: 'Subscribe for more practical explainers.',
        durationSeconds: 45,
      },
    },
    { id: 'gemini', type: 'ai.gemini' },
    { id: 'video', type: 'video.generate' },
    { id: 'voiceover', type: 'audio.voiceover' },
    { id: 'subtitles', type: 'video.subtitles' },
    { id: 'music', type: 'audio.music' },
    { id: 'render', type: 'video.render', config: { quality: 'draft' } },
    { id: 'thumbnail', type: 'video.thumbnail' },
    { id: 'approval', type: 'logic.approval', config: { requireApproval: false } },
    { id: 'youtube', type: 'publish.youtube' },
    { id: 'published', type: 'output.published' },
  ];
  // Four nodes per row, matching the builder's tidy layout (240px nodes, 90px rank gap, ~96px row gap).
  // Links between rows are drawn as orthogonal paths through the row gap.
  const nodes = chain.map((n, i) => ({
    id: n.id,
    type: n.type,
    position: { x: (i % 4) * 330, y: Math.floor(i / 4) * 200 },
    data: { config: { ...defaultNodeConfig(n.type), ...(n.config ?? {}) }, credentialId: null },
  }));
  const edges = chain.slice(1).map((n, i) => ({
    id: `e-${chain[i]!.id}-${n.id}`,
    source: chain[i]!.id,
    target: n.id,
    sourceHandle: null,
    targetHandle: null,
  }));
  return {
    nodes,
    edges,
    settings: { overlapPolicy: 'skip', timezone: opts.timezone ?? 'UTC', maxCostPerExecution: null, executionTimeoutMinutes: 120 },
  };
}

export function blankWorkflow(timezone = 'UTC'): WorkflowDefinition {
  return {
    nodes: [
      {
        id: 'manual',
        type: 'trigger.manual',
        position: { x: 0, y: 0 },
        data: { config: defaultNodeConfig('trigger.manual'), credentialId: null },
      },
    ],
    edges: [],
    settings: { overlapPolicy: 'skip', timezone, maxCostPerExecution: null, executionTimeoutMinutes: 120 },
  };
}
