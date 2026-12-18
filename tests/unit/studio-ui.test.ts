import { describe, expect, it } from 'vitest';
import { applyStudioConfig, automationInfo, defaultStudioConfig, describeInterval } from '@studio/node-registry';
import { buildStages, stageStatus } from '../../apps/web/src/components/studio/stages';
import { videoSources } from '../../apps/web/src/pages/video-sources';

describe('automationInfo', () => {
  it('reports a paused automation’s schedule and whether it uploads publicly', () => {
    const def = applyStudioConfig(
      defaultStudioConfig({ privacy: 'public', schedule: { interval: 30, unit: 'minutes', timezone: 'Europe/Berlin', startDate: null } }),
    );
    expect(automationInfo(def)).toEqual({
      studio: true,
      hasSchedule: true,
      scheduleTrigger: { mode: 'interval', interval: 30, unit: 'minutes', cron: null, timezone: 'Europe/Berlin' },
      publicUpload: true,
    });
  });

  it('is not an automation without a schedule, and a disabled YouTube node is not a public upload', () => {
    const def = applyStudioConfig(defaultStudioConfig({ privacy: 'public', publish: false }));
    expect(automationInfo(def)).toMatchObject({ hasSchedule: false, scheduleTrigger: null, publicUpload: false });
  });

  it('describes intervals', () => {
    expect(describeInterval(6, 'hours')).toBe('Every 6 hours');
    expect(describeInterval(1, 'days')).toBe('Daily');
    expect(describeInterval(2, 'days')).toBe('Every 2 days');
    expect(describeInterval(1, 'minutes')).toBe('Every 1 minute');
    expect(describeInterval(null, null)).toBe('Custom schedule');
  });
});

describe('production stages', () => {
  const row = (status: string, statusDetail: string | null = null) => ({ status, statusDetail }) as never;

  it('maps node states to stage statuses', () => {
    expect(stageStatus([], 'RUNNING')).toBe('pending');
    expect(stageStatus([], 'CANCELLED')).toBe('cancelled');
    expect(stageStatus([row('SUCCESS')], 'RUNNING', false)).toBe('skipped');
    expect(stageStatus([row('RUNNING')], 'RUNNING')).toBe('running');
    expect(stageStatus([row('PENDING', 'retrying')], 'RUNNING')).toBe('retrying');
    expect(stageStatus([row('PENDING', 'waiting_for_provider')], 'WAITING_FOR_PROVIDER')).toBe('waiting');
    expect(stageStatus([row('SUCCESS', 'using_fallback')], 'RUNNING')).toBe('fallback');
    expect(stageStatus([row('WAITING')], 'WAITING_FOR_APPROVAL')).toBe('approval');
    expect(stageStatus([row('SUCCESS'), row('FAILED')], 'FAILED')).toBe('failed');
    expect(stageStatus([row('SUCCESS'), row('SKIPPED')], 'SUCCESS')).toBe('completed');
    expect(stageStatus([row('SKIPPED')], 'SUCCESS')).toBe('skipped');
  });

  it('builds 11 stages and marks disabled steps as skipped', () => {
    const def = applyStudioConfig(defaultStudioConfig({ music: false, publish: false }));
    const stages = buildStages({
      status: 'RUNNING',
      workflowVersion: { nodes: def.nodes },
      nodes: [
        { nodeType: 'trigger.manual', status: 'SUCCESS', attempt: 1, durationMs: 5, startedAt: '2026-12-18T10:00:00Z' },
        { nodeType: 'input.prompt', status: 'SUCCESS', attempt: 1, durationMs: 5, startedAt: '2026-12-18T10:00:01Z' },
        {
          nodeType: 'ai.gemini',
          status: 'PENDING',
          attempt: 2,
          statusDetail: 'waiting_for_provider',
          retryAt: '2026-12-18T10:05:00Z',
          errorMessage: 'busy',
        },
      ] as never,
    });
    expect(stages).toHaveLength(11);
    const by = Object.fromEntries(stages.map((s) => [s.id, s]));
    expect(by.prompt).toMatchObject({ status: 'completed', durationMs: 10 });
    expect(by.script).toMatchObject({ status: 'waiting', attempts: 2, retryAt: '2026-12-18T10:05:00Z', error: 'busy' });
    expect(by.media!.status).toBe('pending');
    expect(by.music!.status).toBe('skipped');
    expect(by.upload!.status).toBe('skipped');
  });
});

describe('video sources', () => {
  it('lists distinct media sources and the voice engine from render metadata', () => {
    expect(
      videoSources({
        metadata: { visuals: [{ source: 'wikimedia' }, { source: 'wikimedia' }, { source: 'library' }], voice: { provider: 'piper' } },
      }),
    ).toEqual({ media: ['Wikimedia Commons', 'Media library'], voice: 'piper' });
    expect(videoSources({ metadata: {} })).toEqual({ media: [], voice: null });
  });
});
