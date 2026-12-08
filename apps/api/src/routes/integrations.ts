import { Router } from 'express';
import {
  GeminiContentProvider,
  YouTubeClient,
  buildAuthUrl,
  createOAuthState,
  createPkcePair,
  exchangeCode,
  revokeToken,
} from '@studio/provider-adapters';
import { StudioError, toStudioError } from '@studio/shared';
import { z } from 'zod';
import { googleOAuthConfigured, googleRedirectUri } from '../config/env.js';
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
import { getMode } from '../services/system-config.js';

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
    const front = app.env.FRONTEND_URL;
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
    if (q.data.error || !q.data.code) return done('error', q.data.error === 'access_denied' ? 'Access was denied' : 'Authorization failed');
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
        return done('error', 'The YouTube upload permission was not granted');
      const client = new YouTubeClient(async () => tokens.access_token);
      const channels = await client.getMyChannels();
      const channel = channels[0];
      if (!channel) return done('error', 'This Google account has no YouTube channel');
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

  return r;
}
