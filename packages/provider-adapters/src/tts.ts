import { StudioError } from '@studio/shared';
import { fetchJson } from './http.js';

/**
 * Google Cloud Text-to-Speech REST API v1 (text:synthesize).
 * Authenticates with an API key restricted to the Text-to-Speech API (sent as
 * the X-Goog-Api-Key header) or with an OAuth access token from a service account.
 */

export interface TtsRequest {
  text: string;
  languageCode: string;
  voiceName?: string;
  speakingRate: number;
  pitch: number;
  audioEncoding: 'MP3' | 'LINEAR16' | 'OGG_OPUS';
  signal?: AbortSignal;
}

export type TtsAuth = { apiKey: string } | { accessToken: string };

const ENDPOINT = 'https://texttospeech.googleapis.com/v1';

/** Google TTS limits input to 5000 bytes per request. */
export const TTS_MAX_INPUT_BYTES = 5000;

function authHeaders(auth: TtsAuth): Record<string, string> {
  return 'apiKey' in auth ? { 'X-Goog-Api-Key': auth.apiKey } : { Authorization: `Bearer ${auth.accessToken}` };
}

export class GoogleTtsClient {
  constructor(private readonly auth: TtsAuth) {
    if ('apiKey' in auth && !auth.apiKey) throw new StudioError('auth', 'Text-to-Speech: API key is missing');
  }

  async synthesize(req: TtsRequest): Promise<Buffer> {
    if (Buffer.byteLength(req.text, 'utf8') > TTS_MAX_INPUT_BYTES) {
      throw new StudioError('validation', `Text-to-Speech: input exceeds ${TTS_MAX_INPUT_BYTES} bytes; split the narration`);
    }
    const body = {
      input: { text: req.text },
      voice: { languageCode: req.languageCode, ...(req.voiceName ? { name: req.voiceName } : {}) },
      audioConfig: { audioEncoding: req.audioEncoding, speakingRate: req.speakingRate, pitch: req.pitch },
    };
    const json = await fetchJson<{ audioContent?: string }>(`${ENDPOINT}/text:synthesize`, {
      provider: 'Text-to-Speech',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(this.auth) },
      body: JSON.stringify(body),
      timeoutMs: 60_000,
      ...(req.signal ? { signal: req.signal } : {}),
    });
    if (!json.audioContent) throw new StudioError('provider', 'Text-to-Speech: response had no audioContent');
    return Buffer.from(json.audioContent, 'base64');
  }

  async test(languageCode = 'en-US'): Promise<string> {
    const json = await fetchJson<{ voices?: unknown[] }>(`${ENDPOINT}/voices?languageCode=${encodeURIComponent(languageCode)}`, {
      provider: 'Text-to-Speech',
      headers: authHeaders(this.auth),
      timeoutMs: 15_000,
    });
    return `Connected. ${json.voices?.length ?? 0} voices available for ${languageCode}.`;
  }
}

export function audioExtension(encoding: TtsRequest['audioEncoding']): string {
  return encoding === 'MP3' ? 'mp3' : encoding === 'LINEAR16' ? 'wav' : 'ogg';
}
