import { describe, expect, it } from 'vitest';
import {
  applyStudioConfig,
  defaultNodeConfig,
  defaultStudioConfig,
  isStudioWorkflow,
  readStudioConfig,
  schedulePreset,
  studioConfigSchema,
} from '@studio/node-registry';
import { validateWorkflow } from '@studio/workflow-engine';
import { defaultVideoWorkflow } from '../../apps/api/src/services/workflow-templates';

const cfgOf = (def: ReturnType<typeof applyStudioConfig>, type: string) => def.nodes.find((n) => n.type === type)!;

describe('studio configuration ↔ workflow', () => {
  it('defaults to safe settings: private, manual approval, Wikimedia, Piper, free-tier fallbacks', () => {
    const c = defaultStudioConfig();
    expect(c).toMatchObject({
      privacy: 'private',
      requireApproval: true,
      visualProvider: 'wikimedia',
      voiceProvider: 'piper',
      schedule: null,
      resolution: '1080p',
    });
    expect(studioConfigSchema.safeParse({ ...c, geminiFallbackModels: ['gemini-4-carbon'] }).success).toBe(false);
  });

  it('builds a complete, valid pipeline that the existing engine accepts', () => {
    const def = applyStudioConfig(defaultStudioConfig({ topic: 'Ocean waves', durationSeconds: 45 }));
    expect(def.nodes).toHaveLength(12);
    expect(isStudioWorkflow(def)).toBe(true);
    expect(cfgOf(def, 'trigger.manual')).toBeTruthy();
    expect(cfgOf(def, 'input.prompt').data.config).toMatchObject({ topic: 'Ocean waves', durationSeconds: 45, topicRotation: 'none' });
    expect(cfgOf(def, 'publish.youtube').data.config).toMatchObject({ privacyStatus: 'private' });
    expect(cfgOf(def, 'logic.approval').data.config).toMatchObject({ requireApproval: true });
    const v = validateWorkflow(def, { demoMode: true });
    expect(v.issues.filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('turning off subtitles, music, thumbnail and publishing disables those nodes and stays valid', () => {
    const def = applyStudioConfig(defaultStudioConfig({ subtitles: false, music: false, thumbnail: false, publish: false }));
    for (const t of ['video.subtitles', 'audio.music', 'video.thumbnail', 'publish.youtube'])
      expect(cfgOf(def, t).data.disabled).toBe(true);
    expect(validateWorkflow(def, { demoMode: true }).issues.filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('a schedule turns it into an automation with the existing schedule trigger', () => {
    const def = applyStudioConfig(
      defaultStudioConfig({ schedule: { interval: 30, unit: 'minutes', timezone: 'Asia/Kolkata', startDate: null } }),
    );
    const t = cfgOf(def, 'trigger.schedule');
    expect(t.data.config).toMatchObject({
      mode: 'interval',
      interval: 30,
      intervalUnit: 'minutes',
      timezone: 'Asia/Kolkata',
      enabled: true,
    });
    expect(schedulePreset({ interval: 30, unit: 'minutes' })).toBe('30m');
    expect(schedulePreset({ interval: 7, unit: 'hours' })).toBe('custom');
    // Removing the schedule turns it back into a run-on-demand workflow (same node id, edges intact).
    const back = applyStudioConfig({ ...readStudioConfig(def, 'x')!, schedule: null }, def);
    expect(back.nodes.find((n) => n.id === t.id)?.type).toBe('trigger.manual');
    expect(back.edges).toEqual(def.edges);
  });

  it('round-trips: reading back gives the same configuration', () => {
    const c = defaultStudioConfig({
      name: 'Space facts',
      topic: 'Facts about Mars',
      title: 'Mars in 60 seconds',
      targetAudience: 'students',
      durationSeconds: 60,
      aspectRatio: '9:16',
      visualProvider: 'local_library',
      allowPhotos: false,
      piperVoice: 'en_US-ljspeech-medium',
      speakingRate: 1.1,
      music: false,
      privacy: 'unlisted',
      requireApproval: false,
      geminiModel: 'gemini-3.8-flash',
      geminiFallbackModels: ['gemini-3.6-flash'],
      schedule: { interval: 1, unit: 'days', timezone: 'UTC', startDate: null },
      maxCostPerExecution: 0.5,
    });
    expect(readStudioConfig(applyStudioConfig(c), 'Space facts')).toEqual(c);
  });

  it('edits an existing workflow in place, keeping ids, positions and advanced settings', () => {
    const base = defaultVideoWorkflow({ timezone: 'UTC' });
    base.nodes.find((n) => n.type === 'video.render')!.data.config = { ...defaultNodeConfig('video.render'), watermarkText: 'My brand' };
    const read = readStudioConfig(base, 'Existing')!;
    expect(read.schedule).toMatchObject({ interval: 6, unit: 'hours' });
    const next = applyStudioConfig({ ...read, topic: 'New topic' }, base);
    expect(next.nodes.map((n) => [n.id, n.position])).toEqual(base.nodes.map((n) => [n.id, n.position]));
    expect(cfgOf(next, 'video.render').data.config).toMatchObject({ watermarkText: 'My brand' });
    expect(cfgOf(next, 'input.prompt').data.config).toMatchObject({ topic: 'New topic' });
  });

  it('refuses workflows that need the advanced builder', () => {
    const def = applyStudioConfig(defaultStudioConfig());
    def.nodes.push({ ...structuredClone(def.nodes.find((n) => n.type === 'ai.gemini')!), id: 'gemini2' });
    expect(isStudioWorkflow(def)).toBe(false);
    expect(readStudioConfig(def, 'x')).toBeNull();
  });
});
