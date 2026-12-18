import type { Credential } from '@prisma/client';
import {
  GeminiContentProvider,
  GoogleTtsClient,
  PexelsClient,
  PixabayClient,
  S3StorageProvider,
  YouTubeClient,
  refreshAccessToken,
} from '@studio/provider-adapters';
import { type CredentialProvider, StudioError, maskSecret, toStudioError } from '@studio/shared';
import { z } from 'zod';
import { googleOAuthConfigured } from '../config/env.js';
import type { AppContext } from '../context.js';
import { json } from '../lib/prisma.js';
import { getMode } from './system-config.js';

/**
 * Credential storage. Secrets are encrypted with AES-256-GCM, bound (via AAD)
 * to the owner and provider, and never returned to clients. Only a masked
 * hint and non-secret metadata are exposed.
 */

export const credentialDataSchemas = {
  gemini: z.object({ apiKey: z.string().min(10).max(200) }),
  google_tts: z.object({ apiKey: z.string().min(10).max(200) }),
  pexels: z.object({ apiKey: z.string().min(10).max(200) }),
  pixabay: z.object({
    apiKey: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]{10,100}$/, 'A Pixabay API key contains only letters, digits and dashes'),
  }),
  s3: z.object({
    bucket: z.string().min(3).max(63),
    region: z.string().min(1).max(40).default('auto'),
    endpoint: z.string().url().optional().or(z.literal('')),
    accessKeyId: z.string().min(4).max(200),
    secretAccessKey: z.string().min(8).max(200),
  }),
  http_header: z.object({
    headerName: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    headerValue: z.string().min(1).max(4000),
  }),
  youtube: z.object({
    refreshToken: z.string().min(10),
    accessToken: z.string().optional(),
    accessTokenExpiresAt: z.number().optional(),
    scope: z.string().optional(),
  }),
} satisfies Record<CredentialProvider, z.ZodTypeAny>;

export type CredentialData<P extends CredentialProvider> = z.infer<(typeof credentialDataSchemas)[P]>;

/** Providers that can be created from the Credentials form (YouTube only via OAuth). */
export const MANUAL_PROVIDERS = ['gemini', 'google_tts', 'pexels', 'pixabay', 's3', 'http_header'] as const;

const aad = (ownerId: string, provider: string) => `credential:${ownerId}:${provider}`;

function hintFor(provider: CredentialProvider, data: Record<string, unknown>): string {
  switch (provider) {
    case 's3':
      return `${String(data.bucket)} / ${maskSecret(String(data.accessKeyId))}`;
    case 'http_header':
      return `${String(data.headerName)}: ${maskSecret(String(data.headerValue))}`;
    case 'youtube':
      return 'OAuth refresh token ••••';
    default:
      return maskSecret(String(data.apiKey ?? ''));
  }
}

export function toPublicCredential(c: Credential) {
  return {
    id: c.id,
    name: c.name,
    provider: c.provider,
    maskedHint: c.maskedHint,
    metadata: c.metadata,
    lastTestedAt: c.lastTestedAt,
    lastTestOk: c.lastTestOk,
    lastTestMessage: c.lastTestMessage,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

export async function createCredential(
  ctx: AppContext,
  ownerId: string,
  input: { name: string; provider: CredentialProvider; data: unknown; metadata?: Record<string, unknown> },
): Promise<Credential> {
  const schema = credentialDataSchemas[input.provider];
  const parsed = schema.safeParse(input.data);
  if (!parsed.success)
    throw new StudioError('validation', `Invalid ${input.provider} credential: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  const data = parsed.data as Record<string, unknown>;
  return ctx.prisma.credential.create({
    data: {
      ownerId,
      name: input.name,
      provider: input.provider,
      encryptedData: ctx.encryptor.encryptJson(data, aad(ownerId, input.provider)),
      maskedHint: hintFor(input.provider, data),
      metadata: json(input.metadata ?? {}),
    },
  });
}

/** Update name and/or secret fields. Omitted/blank secret fields keep their stored value. */
export async function updateCredential(
  ctx: AppContext,
  cred: Credential,
  input: { name?: string; data?: Record<string, unknown>; metadata?: Record<string, unknown> },
): Promise<Credential> {
  const provider = cred.provider as CredentialProvider;
  let encryptedData = cred.encryptedData;
  let maskedHint = cred.maskedHint;
  if (input.data && Object.keys(input.data).length) {
    const current = decryptCredential(ctx, cred) as Record<string, unknown>;
    const merged = { ...current };
    for (const [k, v] of Object.entries(input.data)) if (v !== '' && v !== undefined && v !== null) merged[k] = v;
    const parsed = credentialDataSchemas[provider].safeParse(merged);
    if (!parsed.success)
      throw new StudioError('validation', `Invalid ${provider} credential: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    encryptedData = ctx.encryptor.encryptJson(parsed.data, aad(cred.ownerId, provider));
    maskedHint = hintFor(provider, parsed.data as Record<string, unknown>);
  }
  return ctx.prisma.credential.update({
    where: { id: cred.id },
    data: {
      ...(input.name ? { name: input.name } : {}),
      encryptedData,
      maskedHint,
      ...(input.metadata ? { metadata: json({ ...(cred.metadata as object), ...input.metadata }) } : {}),
    },
  });
}

export function decryptCredential<P extends CredentialProvider>(ctx: AppContext, cred: Credential): CredentialData<P> {
  try {
    return ctx.encryptor.decryptJson<CredentialData<P>>(cred.encryptedData, aad(cred.ownerId, cred.provider));
  } catch {
    throw new StudioError('auth', `Credential "${cred.name}" cannot be decrypted (was ENCRYPTION_KEY changed?)`);
  }
}

export async function loadOwnedCredential(ctx: AppContext, id: string, ownerId: string): Promise<Credential> {
  const cred = await ctx.prisma.credential.findFirst({ where: { id, ownerId } });
  if (!cred) throw new StudioError('not_found', 'Credential not found');
  return cred;
}

/**
 * Return a valid YouTube access token, refreshing (and persisting) it when it
 * is missing or expires within 2 minutes.
 */
export async function youtubeAccessToken(ctx: AppContext, credId: string): Promise<string> {
  const cred = await ctx.prisma.credential.findUnique({ where: { id: credId } });
  if (!cred || cred.provider !== 'youtube') throw new StudioError('auth', 'YouTube credential not found — reconnect the account');
  const data = decryptCredential<'youtube'>(ctx, cred);
  if (data.accessToken && data.accessTokenExpiresAt && data.accessTokenExpiresAt - Date.now() > 120_000) return data.accessToken;
  if (!googleOAuthConfigured(ctx.env)) throw new StudioError('auth', 'Google OAuth client is not configured (GOOGLE_CLIENT_ID/SECRET)');
  const token = await refreshAccessToken(
    { clientId: ctx.env.GOOGLE_CLIENT_ID, clientSecret: ctx.env.GOOGLE_CLIENT_SECRET },
    data.refreshToken,
  );
  const next = {
    ...data,
    accessToken: token.access_token,
    accessTokenExpiresAt: Date.now() + token.expires_in * 1000,
    ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
    ...(token.scope ? { scope: token.scope } : {}),
  };
  await ctx.prisma.credential.update({
    where: { id: cred.id },
    data: { encryptedData: ctx.encryptor.encryptJson(next, aad(cred.ownerId, 'youtube')) },
  });
  return token.access_token;
}

/**
 * Verify a credential with a free metadata request (no generation, no billable
 * usage). Allowed in demo mode because it is an explicit admin action.
 */
export async function testCredential(ctx: AppContext, cred: Credential): Promise<{ ok: boolean; message: string }> {
  let result: { ok: boolean; message: string };
  try {
    const provider = cred.provider as CredentialProvider;
    let message: string;
    switch (provider) {
      case 'gemini': {
        const d = decryptCredential<'gemini'>(ctx, cred);
        message = await new GeminiContentProvider(d.apiKey).test(ctx.env.GEMINI_MODEL);
        break;
      }
      case 'google_tts': {
        const d = decryptCredential<'google_tts'>(ctx, cred);
        message = await new GoogleTtsClient({ apiKey: d.apiKey }).test();
        break;
      }
      case 'pexels': {
        const d = decryptCredential<'pexels'>(ctx, cred);
        message = await new PexelsClient(d.apiKey).test();
        break;
      }
      case 'pixabay': {
        // One small search request through the shared per-key rate limiter.
        const d = decryptCredential<'pixabay'>(ctx, cred);
        message = await new PixabayClient(d.apiKey).test();
        break;
      }
      case 's3': {
        const d = decryptCredential<'s3'>(ctx, cred);
        message = await new S3StorageProvider({
          bucket: d.bucket,
          region: d.region,
          ...(d.endpoint ? { endpoint: d.endpoint } : {}),
          accessKeyId: d.accessKeyId,
          secretAccessKey: d.secretAccessKey,
        }).test();
        break;
      }
      case 'youtube': {
        const client = new YouTubeClient(() => youtubeAccessToken(ctx, cred.id));
        const channels = await client.getMyChannels();
        if (!channels.length) throw new StudioError('permission', 'The Google account has no YouTube channel');
        message = `Connected to channel "${channels[0]!.title}"`;
        break;
      }
      case 'http_header':
        message = 'Stored. Header credentials are verified when an HTTP Request node uses them.';
        break;
      default:
        throw new StudioError('validation', `Unsupported provider ${cred.provider}`);
    }
    result = { ok: true, message };
  } catch (err) {
    const e = toStudioError(err);
    result = { ok: false, message: e.message };
  }
  await ctx.prisma.credential.update({
    where: { id: cred.id },
    data: { lastTestedAt: new Date(), lastTestOk: result.ok, lastTestMessage: result.message.slice(0, 500) },
  });
  return result;
}

export async function isDemo(ctx: AppContext): Promise<boolean> {
  return (await getMode(ctx)).demoMode;
}
