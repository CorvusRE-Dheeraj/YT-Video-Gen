import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GoogleTtsClient, audioExtension } from '@studio/provider-adapters';
import { StudioError, estimateTtsCost } from '@studio/shared';
import { buildCues } from '@studio/workflow-engine';
import { probe } from '../../media/ffmpeg.js';
import { createSilence } from '../../media/pipeline.js';
import { success, type NodeHandler } from '../types.js';
import { type VoiceoverOutput, optionalVoiceover, requireContent, saveAsset, sceneTimeline } from './helpers.js';

interface VoiceCfg {
  provider: 'demo' | 'google_tts';
  languageCode: string;
  voiceName: string;
  speakingRate: number;
  pitch: number;
  audioEncoding: 'MP3' | 'LINEAR16' | 'OGG_OPUS';
}

/** ~150 words per minute at rate 1.0. Used only for the demo placeholder. */
export function estimateSpeechSeconds(text: string, rate: number): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1.5, words / 2.5 / Math.max(0.25, rate));
}

export const voiceoverHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as VoiceCfg;
  const content = requireContent(ctx);
  const useDemo = ctx.isDemo || cfg.provider === 'demo';
  const scenes: VoiceoverOutput['scenes'] = [];

  if (useDemo) {
    await ctx.log('info', 'DEMO voiceover: silent placeholder audio with estimated narration length (no speech is synthesised)');
    for (const s of content.scenes) {
      const d = Math.max(s.durationSeconds - 0.35, estimateSpeechSeconds(s.narration, cfg.speakingRate));
      const file = `voice-${s.sceneId}.wav`;
      await createSilence(ctx.workDir, file, d);
      const saved = await saveAsset(ctx, path.join(ctx.workDir, file), {
        name: file,
        kind: 'AUDIO',
        mimeType: 'audio/wav',
        source: 'demo',
        durationSeconds: d,
        isDemo: true,
      });
      scenes.push({ sceneId: s.sceneId, key: saved.key, durationSeconds: d });
    }
    return success({ voiceover: { provider: 'demo', isDemo: true, scenes } satisfies VoiceoverOutput });
  }

  const cred = await ctx.credential<{ apiKey: string }>(['google_tts'], true);
  const tts = new GoogleTtsClient({ apiKey: cred!.data.apiKey });
  const chars = content.scenes.reduce((n, s) => n + s.narration.length, 0);
  await ctx.assertBudget(estimateTtsCost(ctx.pricing, chars));
  const ext = audioExtension(cfg.audioEncoding);
  for (const [i, s] of content.scenes.entries()) {
    ctx.throwIfCancelled();
    const audio = await tts.synthesize({
      text: s.narration,
      languageCode: cfg.languageCode || content.language,
      ...(cfg.voiceName ? { voiceName: cfg.voiceName } : {}),
      speakingRate: cfg.speakingRate,
      pitch: cfg.pitch,
      audioEncoding: cfg.audioEncoding,
      signal: ctx.signal,
    });
    await ctx.chargeUsage({
      provider: 'google_tts',
      operation: 'text:synthesize',
      characters: s.narration.length,
      estimatedCost: estimateTtsCost(ctx.pricing, s.narration.length),
    });
    const file = `voice-${s.sceneId}.${ext}`;
    await writeFile(path.join(ctx.workDir, file), audio);
    // Measure the real duration — never trust estimates for synchronisation.
    const info = await probe(path.join(ctx.workDir, file));
    if (!info.audio || info.durationSeconds <= 0)
      throw new StudioError('provider', `Text-to-Speech returned unusable audio for scene ${s.sceneId}`);
    const saved = await saveAsset(ctx, path.join(ctx.workDir, file), {
      name: file,
      kind: 'AUDIO',
      mimeType: ext === 'mp3' ? 'audio/mpeg' : ext === 'wav' ? 'audio/wav' : 'audio/ogg',
      source: 'generated',
      license: 'Synthesised with Google Cloud Text-to-Speech',
      durationSeconds: info.durationSeconds,
      isDemo: false,
    });
    scenes.push({ sceneId: s.sceneId, key: saved.key, durationSeconds: info.durationSeconds });
    await ctx.progress((i + 1) / content.scenes.length, `Scene ${i + 1}/${content.scenes.length}`);
  }
  return success({ voiceover: { provider: 'google_tts', isDemo: false, scenes } satisfies VoiceoverOutput });
};

interface SubtitleCfg {
  mode: 'burn' | 'file' | 'both';
  font: string;
  fontSize: number;
  textColor: string;
  backgroundColor: string;
  backgroundOpacity: number;
  position: 'bottom' | 'middle' | 'top';
  maxCharsPerLine: number;
}

export const subtitlesHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as SubtitleCfg;
  const content = requireContent(ctx);
  const voice = optionalVoiceover(ctx);
  const timeline = sceneTimeline(content, voice);
  const cues = buildCues(
    timeline.map((t) => ({ text: t.scene.subtitleText, start: t.start, duration: t.duration })),
    cfg.maxCharsPerLine,
  );
  const timing = voice
    ? 'scene boundaries from measured narration; timing within a scene is estimated'
    : 'estimated from planned scene durations';
  await ctx.log('info', `${cues.length} captions prepared (${timing})`);
  return success({ subtitles: { cues, mode: cfg.mode, style: cfg, timing } });
};

interface MusicCfg {
  source: 'none' | 'uploaded' | 'generated';
  mediaAssetId: string | null;
  volume: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  loop: boolean;
  ducking: boolean;
}

export const musicHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as MusicCfg;
  const settings = { volume: cfg.volume, fadeIn: cfg.fadeInSeconds, fadeOut: cfg.fadeOutSeconds, loop: cfg.loop, ducking: cfg.ducking };
  if (cfg.source === 'none') return success({ music: null });
  if (cfg.source === 'generated') {
    await ctx.log('info', 'Using a locally synthesised ambient pad (royalty-free, generated during rendering)');
    return success({ music: { kind: 'generated', license: 'Synthesised locally — no third-party rights', ...settings } });
  }
  if (!cfg.mediaAssetId) throw new StudioError('validation', 'Select an uploaded music track');
  const asset = await ctx.app.prisma.mediaAsset.findFirst({ where: { id: cfg.mediaAssetId, ownerId: ctx.ownerId, kind: 'AUDIO' } });
  if (!asset) throw new StudioError('validation', 'The selected music track no longer exists');
  if (!asset.license)
    throw new StudioError('validation', 'The selected track has no licence information. Record its licence before using it.');
  await ctx.log(
    'info',
    `Music: ${asset.originalName ?? asset.storageKey} — ${asset.license}${asset.attribution ? ` (${asset.attribution})` : ''}`,
  );
  return success({
    music: {
      kind: 'uploaded',
      key: asset.storageKey,
      assetId: asset.id,
      license: asset.license,
      attribution: asset.attribution,
      ...settings,
    },
  });
};

export async function writeTextFile(dir: string, name: string, text: string): Promise<string> {
  await writeFile(path.join(dir, name), text, 'utf8');
  return name;
}
