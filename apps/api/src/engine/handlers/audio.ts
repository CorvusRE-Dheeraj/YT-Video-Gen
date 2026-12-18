import { createHash } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GoogleTtsClient, PIPER_LIMITS, audioExtension, normalizeNarration } from '@studio/provider-adapters';
import { StudioError, type VideoContent, estimateTtsCost, toStudioError } from '@studio/shared';
import { buildCues } from '@studio/workflow-engine';
import { probe, runFfmpeg } from '../../media/ffmpeg.js';
import { createSilence } from '../../media/pipeline.js';
import { success, type NodeContext, type NodeHandler, type NodeResult } from '../types.js';
import { type VoiceoverOutput, optionalVoiceover, requireContent, saveAsset, sceneTimeline } from './helpers.js';

interface VoiceCfg {
  provider: 'demo' | 'google_tts' | 'piper';
  languageCode: string;
  voiceName: string;
  speakingRate: number;
  pitch: number;
  audioEncoding: 'MP3' | 'LINEAR16' | 'OGG_OPUS';
  piperVoice?: string;
  sentenceSilence?: number;
  voiceVolume?: number;
  normalizeLoudness?: boolean;
}

/** ~150 words per minute at rate 1.0. Used only for the demo placeholder. */
export function estimateSpeechSeconds(text: string, rate: number): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1.5, words / 2.5 / Math.max(0.25, rate));
}

/** Narration longer/shorter than planned by more than this fraction is reported. */
const DURATION_TOLERANCE = 0.25;

/**
 * Piper: free local synthesis. Runs in demo mode too, because it makes no external
 * request and costs nothing. Never falls back to another (paid) provider on failure.
 */
async function piperVoiceover(ctx: NodeContext, cfg: VoiceCfg, content: VideoContent): Promise<NodeResult> {
  const piper = ctx.app.piper;
  const voiceId = cfg.piperVoice || piper.defaultVoice;
  if (!piper.enabled) throw new StudioError('validation', 'Piper TTS is disabled on this server (PIPER_ENABLED=false)');
  if (!piper.runtime())
    throw new StudioError(
      'validation',
      'Piper TTS is not installed. Run "npm run setup:piper" in the project folder (docs/piper-tts-setup.md).',
    );
  const voice = await piper.resolveVoice(voiceId);
  const installed = (await piper.listVoices()).find((v) => v.id === voice.id);
  const modelStat = await stat(voice.modelPath);
  const rate = Math.min(PIPER_LIMITS.speakingRate.max, Math.max(PIPER_LIMITS.speakingRate.min, cfg.speakingRate));
  const silence = cfg.sentenceSilence ?? 0.2;
  const volume = cfg.voiceVolume ?? 1;
  const normalize = cfg.normalizeLoudness ?? true;
  if (rate !== cfg.speakingRate) await ctx.log('warn', `Piper supports speaking rates 0.5–2; using ${rate}`);
  await ctx.log(
    'info',
    `Piper TTS (local, free): voice ${voice.id}, rate ${rate}, ${content.scenes.length} scenes. No external service is called; no API cost.`,
  );
  if (installed && installed.licenseClass !== 'commercial' && installed.licenseClass !== 'attribution')
    await ctx.log('warn', `Voice licence: ${installed.license}. ${installed.licenseNote}`);

  const scenes: VoiceoverOutput['scenes'] = [];
  for (const [i, s] of content.scenes.entries()) {
    ctx.throwIfCancelled();
    const text = normalizeNarration(s.narration);
    if (!text) {
      const d = Math.max(s.durationSeconds - 0.35, 1.15);
      await ctx.log('warn', `Scene ${s.sceneId} has no narration; it keeps its planned ${d.toFixed(1)} s without speech`);
      scenes.push({ sceneId: s.sceneId, key: null, durationSeconds: d });
      continue;
    }
    const file = `voice-${s.sceneId}.wav`;
    const local = path.join(ctx.workDir, file);
    // Content-addressed cache: retries and re-runs reuse audio already synthesised with the same voice, settings and text.
    const cacheKey = `tts-cache/piper/${createHash('sha256')
      .update(JSON.stringify([voice.id, modelStat.size, modelStat.mtimeMs, rate, silence, volume, normalize, text]))
      .digest('hex')}.wav`;
    let elapsedMs = 0;
    let reused = false;
    try {
      if (await ctx.app.storage.stat(cacheKey)) {
        await ctx.app.storage.downloadToFile(cacheKey, local);
        reused = true;
      } else {
        const raw = `piper-raw-${s.sceneId}.wav`;
        const res = await piper.synthesize({
          text,
          voiceId: voice.id,
          speakingRate: rate,
          sentenceSilence: silence,
          volume,
          outFile: path.join(ctx.workDir, raw),
          signal: ctx.signal,
        });
        elapsedMs = res.elapsedMs;
        // Uniform 48 kHz stereo PCM for the rendering pipeline (optionally loudness-normalised).
        const filters = [
          ...(normalize ? ['loudnorm=I=-16:TP=-1.5:LRA=11'] : []),
          'aresample=48000',
          'aformat=sample_fmts=s16:channel_layouts=stereo',
        ];
        await runFfmpeg(['-i', raw, '-af', filters.join(','), '-c:a', 'pcm_s16le', file], {
          cwd: ctx.workDir,
          signal: ctx.signal,
          timeoutMs: 2 * 60_000,
        });
        await ctx.app.storage.putFile(cacheKey, local, 'audio/wav');
      }
      const info = await probe(local);
      if (!info.audio || info.durationSeconds <= 0.05)
        throw new StudioError('validation', `Piper audio for scene ${s.sceneId} is unusable`);
      const saved = await saveAsset(ctx, local, {
        name: file,
        kind: 'AUDIO',
        mimeType: 'audio/wav',
        source: 'generated',
        license: `Synthesised locally with Piper TTS (voice ${voice.id}; ${installed?.license ?? 'see MODEL_CARD'})`,
        durationSeconds: info.durationSeconds,
        isDemo: false,
      });
      scenes.push({ sceneId: s.sceneId, key: saved.key, durationSeconds: info.durationSeconds });
      await ctx.chargeUsage({
        provider: 'piper',
        operation: reused ? 'local_synthesis_cached' : 'local_synthesis',
        estimatedCost: 0,
        characters: text.length,
        generatedSeconds: info.durationSeconds,
      });
      await ctx.log(
        'info',
        reused
          ? `Scene ${s.sceneId}: reused cached narration (${info.durationSeconds.toFixed(2)} s)`
          : `Scene ${s.sceneId}: ${info.durationSeconds.toFixed(2)} s of speech synthesised in ${(elapsedMs / 1000).toFixed(1)} s`,
        { characters: text.length, audioSeconds: info.durationSeconds, processingMs: elapsedMs, sampleRate: info.audio.sampleRate },
      );
    } catch (err) {
      const e = toStudioError(err);
      if (e.kind !== 'cancelled')
        await ctx.chargeUsage({ provider: 'piper', operation: 'local_synthesis_failed', estimatedCost: 0, characters: text.length });
      throw e;
    }
    await ctx.progress((i + 1) / content.scenes.length, `Scene ${i + 1}/${content.scenes.length}`);
  }

  const total = scenes.reduce((n, s) => n + s.durationSeconds, 0);
  const planned = content.scenes.reduce((n, s) => n + s.durationSeconds, 0);
  if (planned > 0 && Math.abs(total - planned) / planned > DURATION_TOLERANCE)
    await ctx.log(
      'warn',
      `Narration lasts ${total.toFixed(1)} s but the script planned ${planned.toFixed(1)} s. Scenes follow the measured narration (speech is never cut), so the video will run about ${total.toFixed(0)} s plus pauses.`,
    );
  return success({
    voiceover: { provider: 'piper', isDemo: false, local: true, voiceId: voice.id, totalSeconds: total, scenes } satisfies VoiceoverOutput &
      Record<string, unknown>,
  });
}

export const voiceoverHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as unknown as VoiceCfg;
  const content = requireContent(ctx);
  if (cfg.provider === 'piper') return piperVoiceover(ctx, cfg, content);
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
