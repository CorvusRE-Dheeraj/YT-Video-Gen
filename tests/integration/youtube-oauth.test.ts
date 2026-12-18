import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { client, createHarness, registerAdmin, resetDatabase, type Client, type Harness } from './harness';

/**
 * Full Google OAuth 2.0 flow for the YouTube integration against a stubbed Google
 * (no request leaves the machine): consent URL, callback, token exchange with PKCE,
 * channel lookup, encrypted storage, no secret in any response, selection in the
 * YouTube Upload node, and clear error messages.
 */

const CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-test-client-secret-value';
const REDIRECT_URI = 'http://localhost:4000/api/integrations/youtube/callback';
const ACCESS_TOKEN = 'ya29.test-access-token-value';
const REFRESH_TOKEN = '1//test-refresh-token-value';
const SCOPES = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';

type TokenReply = { status: number; body: unknown };
let tokenReply: TokenReply;
let channelItems: unknown[];
let tokenRequests: URLSearchParams[];
const saved: Record<string, string | undefined> = {};

let h: Harness;
let admin: Client;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const fakeGoogle = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === 'https://oauth2.googleapis.com/token') {
    tokenRequests.push(new URLSearchParams(String(init?.body ?? '')));
    return jsonResponse(tokenReply.status, tokenReply.body);
  }
  if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
    const auth = new Headers(init?.headers).get('authorization');
    if (auth !== `Bearer ${ACCESS_TOKEN}`) return jsonResponse(401, { error: { message: 'bad token' } });
    return jsonResponse(200, { items: channelItems });
  }
  throw new Error(`Unexpected external request in test: ${url}`);
});

const okTokens = (scope = SCOPES): TokenReply => ({
  status: 200,
  body: { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: 3599, scope, token_type: 'Bearer' },
});

/** Start the flow like the web app does and return the state Google would echo back. */
async function startConsent(): Promise<{ url: URL; state: string }> {
  const res = await admin.get('/integrations/youtube/connect');
  expect(res.status).toBe(200);
  const url = new URL(res.body.url);
  return { url, state: url.searchParams.get('state')! };
}

/** Simulate Google redirecting the browser back to the API callback. */
async function callback(query: Record<string, string>): Promise<URL> {
  const res = await admin.agent.get('/api/integrations/youtube/callback').query(query);
  expect(res.status).toBe(302);
  return new URL(res.headers.location as string);
}

beforeAll(async () => {
  for (const k of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI']) saved[k] = process.env[k];
  Object.assign(process.env, { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_REDIRECT_URI: REDIRECT_URI });
  h = await createHarness();
  await resetDatabase(h.prisma);
  admin = client(h.server);
  await registerAdmin(admin);
  vi.stubGlobal('fetch', fakeGoogle);
});

beforeEach(() => {
  tokenReply = okTokens();
  channelItems = [
    {
      id: 'UC_test_channel',
      snippet: { title: 'Test Channel', customUrl: '@testchannel', thumbnails: { default: { url: 'https://yt3.ggpht.com/x.jpg' } } },
      contentDetails: { relatedPlaylists: { uploads: 'UU_test_channel' } },
    },
  ];
  tokenRequests = [];
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await h?.close();
});

describe('YouTube OAuth (stubbed Google)', () => {
  it('shows the Connect button only when the OAuth client is configured, without exposing it', async () => {
    const res = await admin.get('/integrations');
    expect(res.status).toBe(200);
    const yt = res.body.items.find((i: { id: string }) => i.id === 'youtube');
    expect(yt).toMatchObject({ available: true, unavailableReason: null, status: 'not_connected' });
    expect(JSON.stringify(res.body)).not.toContain(CLIENT_SECRET);
  });

  it('builds a least-privilege consent URL with PKCE, offline access and the exact redirect URI', async () => {
    const { url, state } = await startConsent();
    expect(`${url.origin}${url.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    const p = url.searchParams;
    expect(p.get('client_id')).toBe(CLIENT_ID);
    expect(p.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(p.get('response_type')).toBe('code');
    expect(p.get('scope')).toBe(SCOPES);
    expect(p.get('access_type')).toBe('offline');
    expect(p.get('prompt')).toBe('consent');
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(state.length).toBeGreaterThanOrEqual(40);
    expect(url.toString()).not.toContain(CLIENT_SECRET);
  });

  it('exchanges the code, stores tokens encrypted and never returns them', async () => {
    const { state } = await startConsent();
    const back = await callback({ state, code: '4/test-auth-code' });
    expect(back.origin + back.pathname).toBe('http://localhost:5173/integrations');
    expect(back.searchParams.get('youtube')).toBe('connected');

    // Token request: authorization_code grant with the PKCE verifier and the same redirect URI.
    expect(tokenRequests).toHaveLength(1);
    const t = tokenRequests[0]!;
    expect(t.get('grant_type')).toBe('authorization_code');
    expect(t.get('code')).toBe('4/test-auth-code');
    expect(t.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(t.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{64}$/);

    // Stored encrypted: no plaintext token or secret in the DB row.
    const rows = await h.prisma.credential.findMany({ where: { provider: 'youtube' } });
    expect(rows).toHaveLength(1);
    const raw = JSON.stringify(rows[0]);
    for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, CLIENT_SECRET]) expect(raw).not.toContain(secret);
    expect(rows[0]!.metadata).toMatchObject({
      channelId: 'UC_test_channel',
      channelTitle: 'Test Channel',
      uploadsPlaylistId: 'UU_test_channel',
    });

    // Decrypts to the real tokens on the server only.
    const { decryptCredential } = await import('../../apps/api/src/services/credentials');
    const data = decryptCredential<'youtube'>(h.app, rows[0]!);
    expect(data.refreshToken).toBe(REFRESH_TOKEN);
    expect(data.accessToken).toBe(ACCESS_TOKEN);

    // No API response leaks a token.
    const surfaces = await Promise.all([
      admin.get('/credentials'),
      admin.get('/integrations'),
      admin.get(`/integrations/youtube/channels?credentialId=${rows[0]!.id}`),
    ]);
    for (const s of surfaces) {
      expect(s.status).toBe(200);
      for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, CLIENT_SECRET]) expect(JSON.stringify(s.body)).not.toContain(secret);
    }
    const yt = surfaces[1].body.items.find((i: { id: string }) => i.id === 'youtube');
    expect(yt.status).toBe('connected');
    expect(surfaces[2].body).toMatchObject({ selectedChannelId: 'UC_test_channel' });

    // Audit entry without secrets.
    const auditRows = await h.prisma.auditLog.findMany({ where: { action: 'integration.youtube.connect' } });
    expect(auditRows).toHaveLength(1);
    expect(JSON.stringify(auditRows)).not.toContain(REFRESH_TOKEN);
  });

  it('rejects a replayed state (single use)', async () => {
    const { state } = await startConsent();
    expect((await callback({ state, code: 'first' })).searchParams.get('youtube')).toBe('connected');
    const replay = await callback({ state, code: 'second' });
    expect(replay.searchParams.get('youtube')).toBe('error');
    expect(replay.searchParams.get('message')).toMatch(/invalid or expired/);
  });

  it('lets the connected channel be selected in the YouTube Upload node', async () => {
    const creds = await admin.get('/credentials?provider=youtube');
    const cred = creds.body.items[0] as { id: string; provider: string };
    expect(cred.provider).toBe('youtube');

    const wfs = await admin.get('/workflows');
    const demo = wfs.body.items.find((w: { isDemo: boolean }) => w.isDemo) as { id: string };
    const wf = await admin.get(`/workflows/${demo.id}`);
    const def = wf.body.definition as { nodes: { id: string; type: string; data: { credentialId?: string | null } }[] };
    const publish = def.nodes.find((n) => n.type === 'publish.youtube');
    expect(publish).toBeDefined();
    publish!.data.credentialId = cred.id;

    const validation = await admin.post(`/workflows/${demo.id}/validate`, def);
    expect(validation.status).toBe(200);
    const issues = (validation.body.issues as { nodeId?: string; message: string }[]).filter((i) => i.nodeId === publish!.id);
    expect(issues).toEqual([]);

    // A credential of another provider is rejected for this node.
    const gem = await admin.post('/credentials', {
      name: 'Gemini for test',
      provider: 'gemini',
      data: { apiKey: 'AIza-test-key-1234567890' },
    });
    expect(gem.status).toBe(201);
    publish!.data.credentialId = gem.body.id;
    const wrong = await admin.post(`/workflows/${demo.id}/validate`, def);
    expect((wrong.body.issues as { nodeId?: string }[]).some((i) => i.nodeId === publish!.id)).toBe(true);
  });

  it('explains Google errors clearly', async () => {
    // User clicked "Cancel" on the consent screen.
    let s = await startConsent();
    let back = await callback({ state: s.state, error: 'access_denied' });
    expect(back.searchParams.get('message')).toMatch(/Access was denied/);
    expect(tokenRequests).toHaveLength(0);

    // Wrong client secret in .env.
    tokenReply = { status: 401, body: { error: 'invalid_client', error_description: 'Unauthorized' } };
    s = await startConsent();
    back = await callback({ state: s.state, code: 'c' });
    expect(back.searchParams.get('message')).toMatch(/GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET/);

    // Code expired / already used.
    tokenReply = { status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } };
    s = await startConsent();
    back = await callback({ state: s.state, code: 'c' });
    expect(back.searchParams.get('message')).toMatch(/expired or was already used/);

    // Redirect URI mismatch at the token endpoint.
    tokenReply = { status: 400, body: { error: 'redirect_uri_mismatch', error_description: 'Bad Request' } };
    s = await startConsent();
    back = await callback({ state: s.state, code: 'c' });
    expect(back.searchParams.get('message')).toMatch(/redirect URI does not match/);

    // Upload checkbox left unticked on the granular consent screen.
    tokenReply = okTokens('https://www.googleapis.com/auth/youtube.readonly');
    s = await startConsent();
    back = await callback({ state: s.state, code: 'c' });
    expect(back.searchParams.get('message')).toMatch(/upload videos/);

    // Google account without a channel.
    tokenReply = okTokens();
    channelItems = [];
    s = await startConsent();
    back = await callback({ state: s.state, code: 'c' });
    expect(back.searchParams.get('message')).toMatch(/no YouTube channel/);

    // No refresh token (app was already authorised without offline access).
    tokenReply = { status: 200, body: { access_token: ACCESS_TOKEN, expires_in: 3599, scope: SCOPES, token_type: 'Bearer' } };
    s = await startConsent();
    back = await callback({ state: s.state, code: 'c' });
    expect(back.searchParams.get('message')).toMatch(/refresh token/);

    // None of the error redirects carries a secret.
    for (const secret of [CLIENT_SECRET, ACCESS_TOKEN, REFRESH_TOKEN]) expect(back.toString()).not.toContain(secret);
  });

  it('does not let another signed-in user complete someone else’s consent', async () => {
    const { state } = await startConsent();
    const editor = await admin.post('/users', { name: 'Ed', email: 'ed@studio.test', password: 'Editor-Test-Pass-42', role: 'EDITOR' });
    expect(editor.status).toBe(201);
    const other = client(h.server);
    expect((await other.post('/auth/login', { email: 'ed@studio.test', password: 'Editor-Test-Pass-42' })).status).toBe(200);
    const res = await other.agent.get('/api/integrations/youtube/callback').query({ state, code: 'c' });
    expect(new URL(res.headers.location as string).searchParams.get('message')).toMatch(/account that started/);
    expect(tokenRequests).toHaveLength(0);
    // Anonymous callbacks (no session) are still possible for the starter: the state is the authorisation.
    const anon = await request(h.server).get('/api/integrations/youtube/callback').query({ state, code: 'c' });
    expect(new URL(anon.headers.location as string).searchParams.get('message')).toMatch(/invalid or expired/);
  });
});
