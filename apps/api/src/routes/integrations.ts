import { rm } from 'node:fs/promises';
import { Router } from 'express';
import {
  PIPER_PINNED_VERSION,
  PIPER_VOICE_CATALOG,
  GeminiContentProvider,
  YouTubeClient,
  buildAuthUrl,
  createOAuthState,
  createPkcePair,
  describeOAuthError,
  exchangeCode,
  revokeToken,
} from '@studio/provider-adapters';
import { StudioError, toStudioError } from '@studio/shared';
import { z } from 'zod';
import { frontendBase, googleOAuthConfigured, googleRedirectUri } from '../config/env.js';
import type { AppContext } from '../context.js';
import { requireRole } from '../http/auth.js';
import { param, parse, user } from '../http/util.js';
import { logger } from '../lib/logger.js';
import { json } from '../lib/prisma.js';
import { sha256 } from '../security/crypto.js';
import { audit } from '../services/audit.js';
import {
  createCredential,
  decryptCredential,
  loadOwnedCredential,
  testCredential,
  updateCredential,
  youtubeAccessToken,
} from '../services/credentials.js';
import { GEMINI_FREE_TIER_MODELS, cachedGeminiModels, discoverGeminiModels } from '../services/gemini-models.js';
import { wikimediaContactConfigured } from '../services/media-library.js';
import { PREVIEW_MAX_CHARS } from '../services/piper.js';
import { getMode, getPiperTests, recordPiperTest } from '../services/system-config.js';
import { probe } from '../media/ffmpeg.js';

const PROVIDERS = [
  {
    id: 'gemini',
    name: 'Google Gemini',
    credentialProvider: 'gemini',
    description: 'Structured video scripts, titles, descriptions and tags.',
  },
  {
    id: 'google_video',
    name: 'Google Video Generation',
    credentialProvider: 'gemini',
    description:
      'AI video clips via the Gemini API (gemini-omni models; Veo 3.1 previews were retired on 2026-10-22). Uses the Gemini API key.',
  },
  {
    id: 'google_tts',
    name: 'Google Cloud Text-to-Speech',
    credentialProvider: 'google_tts',
    description: 'Natural narration voices. Use an API key restricted to the Text-to-Speech API.',
  },
  {
    id: 'youtube',
    name: 'YouTube',
    credentialProvider: 'youtube',
    description: 'OAuth 2.0 connection for resumable uploads, metadata and thumbnails.',
  },
  {
    id: 'gcs',
    name: 'Google Cloud Storage',
    credentialProvider: 's3',
    description: 'Media storage via the GCS S3-interoperability endpoint (HMAC keys).',
  },
  {
    id: 's3',
    name: 'S3-compatible storage',
    credentialProvider: 's3',
    description: 'AWS S3, Cloudflare R2, MinIO or any S3-compatible bucket.',
  },
  {
    id: 'pexels',
    name: 'Pexels stock media',
    credentialProvider: 'pexels',
    description: 'Free-to-use licensed stock videos and photos (Pexels License).',
  },
  {
    id: 'pixabay',
    name: 'Pixabay stock media',
    credentialProvider: 'pixabay',
    description:
      'Free stock videos and photos (Pixabay Content License), found from each scene description. Searches are cached for 24 hours and rate limited; runs only when started by a person unless automated use is permitted in Settings.',
  },
] as const;

const OAUTH_STATE_TTL_MS = 10 * 60_000;

export function integrationsRouter(app: AppContext): Router {
  const r = Router();

  r.get('/', requireRole('VIEWER'), async (req, res) => {
    const creds = await app.prisma.credential.findMany({ where: { ownerId: user(req).id } });
    const mode = await getMode(app);
    res.json({
      demoMode: mode.demoMode,
      storage: { provider: app.env.STORAGE_PROVIDER, bucket: app.env.STORAGE_BUCKET || null },
      oauthConfigured: googleOAuthConfigured(app.env),
      // Wikimedia Commons needs no key; only contact details for the User-Agent (never returned here).
      wikimedia: { contactConfigured: wikimediaContactConfigured(app.env.WIKIMEDIA_CONTACT) },
      items: PROVIDERS.map((p) => {
        const matching = creds.filter((c) => c.provider === p.credentialProvider);
        const lastOk = matching
          .filter((c) => c.lastTestOk)
          .sort((a, b) => (b.lastTestedAt?.getTime() ?? 0) - (a.lastTestedAt?.getTime() ?? 0))[0];
        return {
          ...p,
          credentials: matching.map((c) => ({
            id: c.id,
            name: c.name,
            maskedHint: c.maskedHint,
            metadata: c.metadata,
            lastTestOk: c.lastTestOk,
            lastTestedAt: c.lastTestedAt,
            lastTestMessage: c.lastTestMessage,
          })),
          status:
            matching.length === 0
              ? 'not_connected'
              : matching.some((c) => c.lastTestOk === false) && !lastOk
                ? 'error'
                : lastOk
                  ? 'connected'
                  : 'untested',
          lastSuccessfulTestAt: lastOk?.lastTestedAt ?? null,
          ...(p.id === 'youtube'
            ? {
                available: googleOAuthConfigured(app.env),
                unavailableReason: googleOAuthConfigured(app.env) ? null : 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env',
              }
            : {}),
        };
      }),
    });
  });

  /** Test a Gemini key without saving it, or a saved credential. Uses a free metadata call. */
  r.post('/gemini/test', requireRole('EDITOR'), async (req, res) => {
    const body = parse(
      z.object({ credentialId: z.string().max(64).optional(), apiKey: z.string().min(10).max(200).optional() }),
      req.body ?? {},
    );
    if (body.credentialId) {
      const cred = await loadOwnedCredential(app, body.credentialId, user(req).id);
      return res.json(await testCredential(app, cred));
    }
    if (!body.apiKey) throw new StudioError('validation', 'Provide credentialId or apiKey');
    try {
      res.json({ ok: true, message: await new GeminiContentProvider(body.apiKey).test(app.env.GEMINI_MODEL) });
    } catch (err) {
      res.json({ ok: false, message: toStudioError(err).message });
    }
  });

  /**
   * Gemini models available to a saved API key (models.list; no tokens consumed). Without `refresh` only the
   * 24-hour cache is read (no request). Each entry says whether the model has verified free-tier access,
   * which is what the node's fallback list accepts.
   */
  r.post('/gemini/models', requireRole('EDITOR'), async (req, res) => {
    const body = parse(z.object({ credentialId: z.string().min(1).max(64), refresh: z.boolean().default(false) }), req.body ?? {});
    const cred = await loadOwnedCredential(app, body.credentialId, user(req).id);
    if (cred.provider !== 'gemini') throw new StudioError('validation', 'Choose a Gemini API key credential');
    if (!body.refresh) {
      return res.json({ ok: true, freeTierModels: GEMINI_FREE_TIER_MODELS, discovery: await cachedGeminiModels(app, cred.id) });
    }
    try {
      const provider = new GeminiContentProvider(decryptCredential<'gemini'>(app, cred).apiKey);
      const discovery = await discoverGeminiModels(app, cred.id, () => provider.listModels(), { refresh: true });
      res.json({ ok: true, freeTierModels: GEMINI_FREE_TIER_MODELS, discovery });
    } catch (err) {
      res.json({ ok: false, message: toStudioError(err).message, freeTierModels: GEMINI_FREE_TIER_MODELS, discovery: null });
    }
  });

  /** Start Google OAuth (authorization code + PKCE). Returns the consent URL. */
  r.get('/youtube/connect', requireRole('EDITOR'), async (req, res) => {
    if (!googleOAuthConfigured(app.env))
      throw new StudioError('validation', 'Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
    const q = parse(
      z.object({ name: z.string().trim().min(1).max(80).optional(), credentialId: z.string().max(64).optional() }),
      req.query,
    );
    const u = user(req);
    if (q.credentialId) await loadOwnedCredential(app, q.credentialId, u.id);
    const state = createOAuthState();
    const pkce = createPkcePair();
    await app.prisma.oAuthState.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    await app.prisma.oAuthState.create({
      data: {
        id: sha256(state),
        userId: u.id,
        provider: 'youtube',
        encryptedCodeVerifier: app.encryptor.encrypt(pkce.verifier, 'oauth'),
        credentialName: q.name ?? null,
        credentialId: q.credentialId ?? null,
        expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
      },
    });
    const url = buildAuthUrl(
      { clientId: app.env.GOOGLE_CLIENT_ID, clientSecret: app.env.GOOGLE_CLIENT_SECRET, redirectUri: googleRedirectUri(app.env) },
      state,
      pkce.challenge,
    );
    res.json({ url });
  });

  /**
   * OAuth callback (browser redirect from Google). The state is single-use,
   * bound to the user who started the flow, and expires after 10 minutes.
   */
  r.get('/youtube/callback', async (req, res) => {
    const front = frontendBase(app.env);
    const done = (status: 'connected' | 'error', message?: string) =>
      res.redirect(`${front}/integrations?youtube=${status}${message ? `&message=${encodeURIComponent(message.slice(0, 200))}` : ''}`);
    const q = z
      .object({ state: z.string().min(10).max(200), code: z.string().max(2000).optional(), error: z.string().max(200).optional() })
      .safeParse(req.query);
    if (!q.success) return done('error', 'Invalid OAuth callback');
    const stateRow = await app.prisma.oAuthState.findUnique({ where: { id: sha256(q.data.state) } });
    if (stateRow) await app.prisma.oAuthState.delete({ where: { id: stateRow.id } }).catch(() => undefined);
    if (!stateRow || stateRow.expiresAt < new Date() || stateRow.provider !== 'youtube')
      return done('error', 'OAuth state is invalid or expired — try again');
    // The SameSite=Strict session cookie is not sent on this cross-site redirect, so the
    // high-entropy, single-use, user-bound state is the authorisation for this callback.
    if (req.user && req.user.id !== stateRow.userId) return done('error', 'Please sign in with the account that started the connection');
    if (q.data.error || !q.data.code) return done('error', describeOAuthError(q.data.error));
    try {
      const verifier = app.encryptor.decrypt(stateRow.encryptedCodeVerifier, 'oauth');
      const tokens = await exchangeCode(
        { clientId: app.env.GOOGLE_CLIENT_ID, clientSecret: app.env.GOOGLE_CLIENT_SECRET, redirectUri: googleRedirectUri(app.env) },
        q.data.code,
        verifier,
      );
      if (!tokens.refresh_token)
        return done(
          'error',
          'Google did not return a refresh token. Remove the app from your Google account permissions and connect again.',
        );
      const granted = tokens.scope.split(' ');
      if (!granted.includes('https://www.googleapis.com/auth/youtube.upload'))
        return done(
          'error',
          'The "upload videos" permission was not granted. Click Connect again and tick every YouTube checkbox on the Google consent screen.',
        );
      if (!granted.includes('https://www.googleapis.com/auth/youtube.readonly'))
        return done(
          'error',
          'The "view your YouTube account" permission was not granted. It is needed to confirm the channel and reconcile uploads.',
        );
      const client = new YouTubeClient(async () => tokens.access_token);
      const channels = await client.getMyChannels();
      const channel = channels[0];
      if (!channel)
        return done(
          'error',
          'This Google account has no YouTube channel. Create one at youtube.com (or pick the brand account that owns it) and connect again.',
        );
      const data = {
        refreshToken: tokens.refresh_token,
        accessToken: tokens.access_token,
        accessTokenExpiresAt: Date.now() + tokens.expires_in * 1000,
        scope: tokens.scope,
      };
      const metadata = {
        channelId: channel.id,
        channelTitle: channel.title,
        customUrl: channel.customUrl ?? null,
        thumbnailUrl: channel.thumbnailUrl ?? null,
        uploadsPlaylistId: channel.uploadsPlaylistId ?? null,
        connectedAt: new Date().toISOString(),
      };
      let credId: string;
      if (stateRow.credentialId) {
        const existing = await loadOwnedCredential(app, stateRow.credentialId, stateRow.userId);
        const updated = await app.prisma.credential.update({
          where: { id: existing.id },
          data: {
            encryptedData: app.encryptor.encryptJson(data, `credential:${existing.ownerId}:youtube`),
            metadata: json(metadata),
            lastTestOk: true,
            lastTestedAt: new Date(),
            lastTestMessage: `Connected to channel "${channel.title}"`,
          },
        });
        credId = updated.id;
      } else {
        let name = stateRow.credentialName ?? `YouTube: ${channel.title}`.slice(0, 80);
        for (let i = 2; await app.prisma.credential.findFirst({ where: { ownerId: stateRow.userId, name } }); i++)
          name = `YouTube: ${channel.title} (${i})`.slice(0, 80);
        const cred = await createCredential(app, stateRow.userId, { name, provider: 'youtube', data, metadata });
        await app.prisma.credential.update({
          where: { id: cred.id },
          data: { lastTestOk: true, lastTestedAt: new Date(), lastTestMessage: `Connected to channel "${channel.title}"` },
        });
        credId = cred.id;
      }
      await audit(app, {
        userId: stateRow.userId,
        action: 'integration.youtube.connect',
        resourceType: 'credential',
        resourceId: credId,
        metadata: { channelId: channel.id },
      });
      return done('connected');
    } catch (err) {
      logger.warn({ err: toStudioError(err).message }, 'YouTube OAuth callback failed');
      return done('error', toStudioError(err).message);
    }
  });

  /** Channels visible to a connected YouTube credential (for confirmation in the UI). */
  r.get('/youtube/channels', requireRole('VIEWER'), async (req, res) => {
    const q = parse(z.object({ credentialId: z.string().max(64) }), req.query);
    const cred = await loadOwnedCredential(app, q.credentialId, user(req).id);
    if (cred.provider !== 'youtube') throw new StudioError('validation', 'Not a YouTube credential');
    const client = new YouTubeClient(() => youtubeAccessToken(app, cred.id));
    const channels = await client.getMyChannels();
    res.json({ items: channels, selectedChannelId: (cred.metadata as { channelId?: string }).channelId ?? null });
  });

  r.post('/youtube/disconnect', requireRole('EDITOR'), async (req, res) => {
    const body = parse(z.object({ credentialId: z.string().max(64) }), req.body);
    const u = user(req);
    const cred = await loadOwnedCredential(app, body.credentialId, u.id);
    if (cred.provider !== 'youtube') throw new StudioError('validation', 'Not a YouTube credential');
    try {
      await revokeToken(decryptCredential<'youtube'>(app, cred).refreshToken);
    } catch {
      /* already revoked */
    }
    await app.prisma.credential.delete({ where: { id: cred.id } });
    await audit(app, { userId: u.id, action: 'integration.youtube.disconnect', resourceType: 'credential', resourceId: cred.id });
    res.status(204).end();
  });

  r.post('/youtube/:id/select-channel', requireRole('EDITOR'), async (req, res) => {
    const u = user(req);
    const cred = await loadOwnedCredential(app, param(req, 'id'), u.id);
    const body = parse(z.object({ channelId: z.string().min(1).max(64) }), req.body);
    const client = new YouTubeClient(() => youtubeAccessToken(app, cred.id));
    const channel = (await client.getMyChannels()).find((c) => c.id === body.channelId);
    if (!channel) throw new StudioError('validation', 'Channel is not available to this account');
    const updated = await updateCredential(app, cred, {
      metadata: { channelId: channel.id, channelTitle: channel.title, uploadsPlaylistId: channel.uploadsPlaylistId ?? null },
    });
    res.json({ id: updated.id, metadata: updated.metadata });
  });

  // ---------------------------------------------------------------- Piper TTS (local, free)

  r.get('/piper/status', requireRole('VIEWER'), async (_req, res) => {
    res.json(await piperStatus(app));
  });

  r.get('/piper/voices', requireRole('VIEWER'), async (_req, res) => {
    const installed = await app.piper.listVoices();
    res.json({
      defaultVoice: app.piper.defaultVoice,
      installed,
      catalog: PIPER_VOICE_CATALOG.map((v) => ({ ...v, installed: installed.some((i) => i.id === v.id && i.status === 'ok') })),
    });
  });

  /** Installation check (runtime + model files) or a real local synthesis validated with FFprobe. */
  r.post('/piper/test', requireRole('EDITOR'), async (req, res) => {
    const body = parse(
      z.object({ mode: z.enum(['installation', 'voice']), voiceId: z.string().max(80).optional() }).strict(),
      req.body ?? {},
    );
    const u = user(req);
    if (body.mode === 'installation') {
      const result = await piperInstallationCheck(app);
      await recordPiperTest(
        app,
        {
          at: new Date().toISOString(),
          ok: result.ok,
          kind: 'installation',
          voiceId: null,
          message: result.message,
          durationSeconds: null,
          synthesized: false,
        },
        u.id,
      );
      return res.json(result);
    }
    const voiceId = body.voiceId || app.piper.defaultVoice;
    const file = app.piper.testFile();
    try {
      const out = await app.piper.synthesize({
        text: 'This is a Piper text-to-speech test. The voice is generated locally, without any paid cloud service.',
        voiceId,
        speakingRate: 1,
        sentenceSilence: 0.2,
        volume: 1,
        outFile: file,
      });
      const info = await probe(file);
      if (!info.audio || info.durationSeconds <= 0)
        throw new StudioError('validation', 'FFprobe found no audio stream in the Piper output');
      const message = `Synthesised ${info.durationSeconds.toFixed(2)} s of speech with ${out.voiceId} (${info.audio.sampleRate} Hz, ${info.audio.channels} ch, ${info.audio.codec}) in ${(out.elapsedMs / 1000).toFixed(1)} s`;
      await recordPiperTest(
        app,
        {
          at: new Date().toISOString(),
          ok: true,
          kind: 'voice',
          voiceId: out.voiceId,
          message,
          durationSeconds: info.durationSeconds,
          synthesized: true,
        },
        u.id,
      );
      res.json({ ok: true, message, durationSeconds: info.durationSeconds, sampleRate: info.audio.sampleRate, elapsedMs: out.elapsedMs });
    } catch (err) {
      const e = toStudioError(err);
      await recordPiperTest(
        app,
        {
          at: new Date().toISOString(),
          ok: false,
          kind: 'voice',
          voiceId,
          message: e.message.slice(0, 500),
          durationSeconds: null,
          synthesized: false,
        },
        u.id,
      );
      res.json({ ok: false, message: e.message });
    } finally {
      await rm(file, { force: true }).catch(() => undefined);
    }
  });

  r.post('/piper/preview', requireRole('EDITOR'), async (req, res) => {
    const body = parse(
      z
        .object({
          voiceId: z.string().max(80).optional(),
          text: z.string().trim().min(1).max(PREVIEW_MAX_CHARS).default(DEFAULT_PREVIEW_TEXT),
          speakingRate: z.number().min(0.5).max(2).default(1),
          sentenceSilence: z.number().min(0).max(2).default(0.2),
          voiceVolume: z.number().min(0.1).max(3).default(1),
        })
        .strict(),
      req.body ?? {},
    );
    const u = user(req);
    const preview = await app.piper.createPreview(u.id, {
      text: body.text,
      voiceId: body.voiceId || app.piper.defaultVoice,
      speakingRate: body.speakingRate,
      sentenceSilence: body.sentenceSilence,
      volume: body.voiceVolume,
    });
    await recordPiperTest(
      app,
      {
        at: new Date().toISOString(),
        ok: true,
        kind: 'preview',
        voiceId: preview.voiceId,
        message: `Preview: ${preview.durationSeconds.toFixed(2)} s with ${preview.voiceId}`,
        durationSeconds: preview.durationSeconds,
        synthesized: true,
      },
      u.id,
    );
    res.json({ ...preview, url: `/api/integrations/piper/preview/${preview.id}` });
  });

  /** Preview audio for its owner only; ids are random and expire after 15 minutes. */
  r.get('/piper/preview/:id', requireRole('VIEWER'), async (req, res) => {
    const file = app.piper.previewFile(user(req).id, param(req, 'id'));
    if (!file) throw new StudioError('not_found', 'Preview not found or expired');
    const download = req.query.download === '1';
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'private, max-age=900');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="piper-preview.wav"`);
    res.sendFile(file, { dotfiles: 'allow' });
  });

  /** Download a voice from the official catalogue (huggingface.co/rhasspy/piper-voices), verified by size and MD5. */
  r.post('/piper/voices/install', requireRole('ADMIN'), async (req, res) => {
    const body = parse(z.object({ voiceId: z.string().max(80) }).strict(), req.body ?? {});
    const u = user(req);
    const result = await app.piper.installVoice(body.voiceId);
    await audit(app, {
      userId: u.id,
      action: 'integration.piper.voice_install',
      resourceType: 'piper_voice',
      resourceId: body.voiceId,
      metadata: { downloadedBytes: result.downloadedBytes, alreadyInstalled: result.alreadyInstalled },
    });
    res.json(result);
  });

  r.delete('/piper/voices/:id', requireRole('ADMIN'), async (req, res) => {
    const id = param(req, 'id');
    const u = user(req);
    await app.piper.removeVoice(id);
    await audit(app, { userId: u.id, action: 'integration.piper.voice_remove', resourceType: 'piper_voice', resourceId: id });
    res.status(204).end();
  });

  return r;
}

export const DEFAULT_PREVIEW_TEXT =
  'Welcome to AI Workflow Studio. This voiceover is generated locally using Piper text-to-speech, without any paid cloud API.';

async function piperInstallationCheck(app: AppContext) {
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  const piper = app.piper;
  checks.push({ name: 'Enabled', ok: piper.enabled, detail: piper.enabled ? 'PIPER_ENABLED=true' : 'PIPER_ENABLED=false' });
  const source = piper.runtimeSource();
  checks.push({
    name: 'Runtime',
    ok: source !== 'none',
    detail: source === 'none' ? 'Piper is not installed — run "npm run setup:piper"' : `Found (${source})`,
  });
  const version = source === 'none' ? null : await piper.version(true);
  checks.push({
    name: 'Version',
    ok: Boolean(version),
    detail: version
      ? version === PIPER_PINNED_VERSION
        ? `piper ${version} (pinned version)`
        : `piper ${version} (pinned version is ${PIPER_PINNED_VERSION})`
      : 'Could not run "piper --version"',
  });
  const voices = await piper.listVoices();
  const valid = voices.filter((v) => v.status === 'ok');
  checks.push({
    name: 'Voice models',
    ok: valid.length > 0,
    detail: valid.length ? `${valid.length} installed (${valid.map((v) => v.id).join(', ')})` : 'No voice model installed',
  });
  for (const v of voices.filter((x) => x.status !== 'ok'))
    checks.push({ name: `Voice ${v.id}`, ok: false, detail: v.problem ?? 'invalid' });
  const def = voices.find((v) => v.id === piper.defaultVoice);
  checks.push({
    name: 'Default voice',
    ok: def?.status === 'ok',
    detail: def
      ? def.status === 'ok'
        ? piper.defaultVoice
        : `${piper.defaultVoice}: ${def.problem}`
      : `${piper.defaultVoice} is not installed`,
  });
  const ok = checks.every((c) => c.ok);
  return {
    ok,
    checks,
    message: ok
      ? 'Piper runtime and voice files are in place. Use "Test voice" to synthesise real audio.'
      : checks.find((c) => !c.ok)!.detail,
  };
}

export async function piperStatus(app: AppContext) {
  const piper = app.piper;
  const source = piper.runtimeSource();
  const [version, voices, tests] = await Promise.all([
    source === 'none' ? Promise.resolve(null) : piper.version(),
    piper.listVoices(),
    getPiperTests(app),
  ]);
  const valid = voices.filter((v) => v.status === 'ok');
  const lastSynthesis = tests.voice;
  const state = !piper.enabled
    ? 'disabled'
    : source === 'none'
      ? 'not_installed'
      : valid.length === 0
        ? 'no_voices'
        : lastSynthesis?.ok && lastSynthesis.synthesized
          ? 'connected'
          : lastSynthesis && !lastSynthesis.ok
            ? 'error'
            : 'untested';
  return {
    provider: 'Piper TTS',
    type: 'Local text-to-speech',
    cost: 'Free local inference — $0.00 external API cost (uses your own CPU and electricity)',
    apiKeyRequired: false,
    billingRequired: false,
    internetRequiredForSynthesis: false,
    enabled: piper.enabled,
    state,
    installed: source !== 'none',
    runtimeSource: source,
    version,
    pinnedVersion: PIPER_PINNED_VERSION,
    voicesInstalled: valid.length,
    voiceIds: valid.map((v) => v.id),
    defaultVoice: piper.defaultVoice,
    defaultVoiceInstalled: valid.some((v) => v.id === piper.defaultVoice),
    lastTest: lastSynthesis,
    lastSuccessfulTestAt: lastSynthesis?.ok ? lastSynthesis.at : null,
    lastInstallationCheck: tests.installation,
    limits: {
      maxCharsPerScene: piper.maxChars,
      previewMaxChars: Math.min(PREVIEW_MAX_CHARS, piper.maxChars),
      timeoutMs: piper.opts.timeoutMs,
      maxConcurrentJobs: piper.opts.maxConcurrent,
    },
    busy: piper.busy(),
    setupCommand: 'npm run setup:piper',
    setupDoc: 'docs/piper-tts-setup.md',
  };
}
